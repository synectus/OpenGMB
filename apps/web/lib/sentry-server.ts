import { errorFromInfo, fingerprintOf, setErrorForwarder } from "@opengmb/core";
import { sentryOptions } from "@opengmb/core/sentry-scrub";

/** Drops the `sentry-trace` and `baggage` entries from a Server-Timing value; what is left (other tools' timings) stays. */
export function withoutSentryTimings(value: string): string {
  return value
    .replace(/(?:^|,\s*)(?:sentry-trace|baggage);desc="[^"]*"/g, "")
    .replace(/^\s*,\s*/, "")
    .trim();
}

type TimingResponse = {
  writeHead: (...args: unknown[]) => unknown;
  getHeader: (n: string) => unknown;
  setHeader: (n: string, v: string) => unknown;
  removeHeader: (n: string) => unknown;
};

/**
 * The Next.js SDK's init always adds a Server-Timing header (sentry-trace + baggage: trace id, release, environment, public key) to
 * HTML responses, even with tracing off. This integration is set up BEFORE that hook is registered, so its writeHead wrapper is the
 * inner one: it runs after the SDK has written the header and before the headers are flushed, and removes it.
 */
const noServerTimingTrace = {
  name: "NoServerTimingTrace",
  setup(client: { on: (hook: "httpServerRequest", cb: (req: unknown, res: unknown) => void) => unknown }) {
    client.on("httpServerRequest", (_req, res) => {
      const r = res as TimingResponse;
      if (typeof r?.writeHead !== "function") return;
      const writeHead = r.writeHead.bind(r);
      r.writeHead = (...args: unknown[]) => {
        const last = args[args.length - 1];
        if (args.length > 1 && last && typeof last === "object" && !Array.isArray(last)) {
          const h = last as Record<string, unknown>;
          for (const k of Object.keys(h)) if (k.toLowerCase() === "server-timing" && typeof h[k] === "string") {
            const left = withoutSentryTimings(h[k]);
            if (left) h[k] = left;
            else delete h[k];
          }
        }
        const current = r.getHeader("server-timing");
        const text = Array.isArray(current) ? current.join(", ") : typeof current === "string" ? current : "";
        if (/sentry-trace|baggage/.test(text)) {
          const left = withoutSentryTimings(text);
          if (left) r.setHeader("Server-Timing", left);
          else r.removeHeader("server-timing");
        }
        return writeHead(...args);
      };
    });
  },
};

/** OBS1: server-side error tracking for web. Without SENTRY_DSN nothing is imported or sent. Returns whether it is on. */
export async function initWebSentry(
  env: Record<string, string | undefined>,
  overrides: Record<string, unknown> = {},
): Promise<boolean> {
  const opts = sentryOptions("web", env);
  if (!opts) {
    console.log(`[startup] web: sentry=off node=${process.version}`);
    return false;
  }
  const Sentry = await import("@sentry/nextjs");
  // The SDK reads this env var when tracesSampleRate is unset, and any value turns tracing on.
  delete process.env.SENTRY_TRACES_SAMPLE_RATE;
  Sentry.init({
    ...opts,
    // GlitchTip does not support sessions: drop the process session, and re-add the Http integration with request sessions
    // off (its default is on). Next.js's own init already replaced it with disableIncomingRequestSpans, which is kept here.
    integrations: (defaults) => [
      // OnUnhandledRejection is dropped: Next.js handles rejections itself, and the SDK's handler would only add a second one.
      ...defaults.filter((i) => !["ProcessSession", "Http", "OnUnhandledRejection"].includes(i.name)),
      Sentry.httpIntegration({ sessions: false, breadcrumbs: false, tracePropagation: false, disableIncomingRequestSpans: true }),
      noServerTimingTrace,
    ],
    ...overrides,
  });
  setErrorForwarder((source, info) => {
    // FX12 (owner decision, 2026-11-27): errorFromInfo carries the real message, cause chain, stack and context; scrubEvent removes credentials only.
    // One issue per bug, not per customer: the key ignores ids, emails and digits in the message (the same key as the stored error row).
    Sentry.captureException(errorFromInfo(info), { fingerprint: [fingerprintOf(source, info)] });
  });
  if (env.SENTRY_TEST_EVENT?.trim()) {
    const t = new Error("Sentry test event from web");
    t.name = "SentryTestEvent";
    Sentry.captureException(t);
  }
  console.log(`[startup] web: sentry=on release=${opts.release?.slice(0, 12) ?? "unknown"} node=${process.version}`);
  return true;
}
