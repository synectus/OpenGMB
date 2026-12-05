// OBS1: browser error tracking. NEXT_PUBLIC_* is inlined at build, so without a DSN this block is removed and the
// SDK chunk is never fetched. Only our own scrubber module is imported besides the SDK (client-safe).
// FX12 (owner decision, 2026-11-27): events carry the real message, the page URL with its query string and who is signed in; the same
// credential-only scrubber as the server runs in beforeSend.
const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;

// Integrations kept (names checked in @sentry/browser 11.16.0 and @sentry/nextjs 11.16.0): window.onerror and unhandled
// rejections (GlobalHandlers), BrowserApiErrors, LinkedErrors, Dedupe, EventFilters, FunctionToString, HttpContext (the page URL
// and referrer) and the Next.js stack-frame normaliser that source maps need. Everything else is dropped: breadcrumbs, console,
// sessions (GlitchTip does not support them), tracing, replay and feedback.
const KEPT_INTEGRATIONS = [
  "EventFilters",
  "FunctionToString",
  "BrowserApiErrors",
  "GlobalHandlers",
  "LinkedErrors",
  "HttpContext",
  "Dedupe",
  "NextjsClientStackFrameNormalization",
];

// The SDK leaves the query string out of the page URL (urlQueryParams is off); the page address is read here, credentials are removed by scrubEvent.
const withPageUrl = <T extends { request?: { url?: string } }>(event: T): T =>
  typeof location === "undefined" ? event : { ...event, request: { ...event.request, url: location.href } };

if (dsn) {
  void Promise.all([import("@sentry/nextjs"), import("@opengmb/core/sentry-scrub"), import("./lib/error-route")]).then(([S, { sentryOptions, scrubEvent }, { getBrowserContext }]) => {
    const o = sentryOptions("browser", {
      NEXT_PUBLIC_SENTRY_DSN: dsn,
      SOURCE_COMMIT: process.env.NEXT_PUBLIC_SENTRY_RELEASE,
    });
    // The route pattern, the signed-in user and the org come from the page (ErrorRouteTag, ErrorUserTag).
    if (o) S.init({ ...o, beforeSend: (event, hint) => scrubEvent(withPageUrl(event), hint, getBrowserContext()), integrations: (defaults) => defaults.filter((i) => KEPT_INTEGRATIONS.includes(i.name)) });
  });
}

export {};
