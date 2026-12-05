import { errorFromInfo, fingerprintOf, setErrorForwarder } from "@opengmb/core";
import { sentryOptions } from "@opengmb/core/sentry-scrub";

/**
 * OBS1: error tracking for the worker service. Without SENTRY_DSN nothing is imported, initialised or sent.
 * `overrides` is for tests only (a fake transport).
 */
export async function initSentry(
  service: "worker",
  env: Record<string, string | undefined> = process.env,
  overrides: Record<string, unknown> = {},
): Promise<boolean> {
  const opts = sentryOptions(service, env);
  if (!opts) {
    console.log(`[startup] ${service}: sentry=off node=${process.version}`);
    return false;
  }
  const Sentry = await import("@sentry/node");
  // The SDK reads this env var when tracesSampleRate is unset, and any value turns tracing on.
  delete process.env.SENTRY_TRACES_SAMPLE_RATE;
  Sentry.init({
    ...opts,
    // GlitchTip does not support sessions: drop the process session, and re-add the Http integration with request sessions
    // off (its default is on and sends an aggregated "sessions" item per minute of traffic). No outgoing-request breadcrumbs or trace headers either.
    integrations: (defaults) => [
      // OnUnhandledRejection is dropped: the worker's own unhandledRejection handler (index.ts) already records and forwards the
      // error, so the SDK's integration would capture it a second time and its handler is the one that changes behaviour.
      ...defaults.filter((i) => !["ProcessSession", "Http", "OnUnhandledRejection"].includes(i.name)),
      Sentry.httpIntegration({ sessions: false, breadcrumbs: false, tracePropagation: false }),
    ],
    ...overrides,
  });
  setErrorForwarder((source, info) => {
    // FX12 (owner decision, 2026-11-27): errorFromInfo carries the real message, cause chain, stack and context; scrubEvent removes credentials only.
    // One issue per bug, not per customer: the key ignores ids, emails and digits in the message (the same key as the stored error row).
    Sentry.captureException(errorFromInfo(info), { fingerprint: [fingerprintOf(source, info)] });
  });
  if (env.SENTRY_TEST_EVENT?.trim()) {
    const t = new Error(`Sentry test event from ${service}`);
    t.name = "SentryTestEvent";
    Sentry.captureException(t);
  }
  console.log(`[startup] ${service}: sentry=on release=${opts.release?.slice(0, 12) ?? "unknown"} node=${process.version}`);
  return true;
}

/** Sends what the tracker still holds, at most `ms`, so the error that caused a shutdown is not lost. A no-op when Sentry is off. */
export async function flushSentry(ms = 2000): Promise<void> {
  if (!process.env.SENTRY_DSN?.trim()) return;
  try {
    await (await import("@sentry/node")).flush(ms);
  } catch {
    // shutting down: nothing to do about it
  }
}
