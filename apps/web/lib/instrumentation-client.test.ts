import { afterEach, describe, expect, it, vi } from "vitest";

// OBS1 Done-when 4 for the browser: no DSN means the SDK module is never loaded.
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.doUnmock("@sentry/nextjs");
});

describe("instrumentation-client", () => {
  it("without NEXT_PUBLIC_SENTRY_DSN the SDK is never imported or initialised", async () => {
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "");
    const factory = vi.fn(() => ({ init: vi.fn() }));
    vi.doMock("@sentry/nextjs", factory);
    await import("../instrumentation-client");
    await new Promise((r) => setTimeout(r, 20));
    expect(factory).not.toHaveBeenCalled();
  });

  it("with a DSN it inits once, tracing off, scrubber on, and keeps only the error integrations", async () => {
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "https://k@gt.example.com/3");
    const init = vi.fn();
    vi.doMock("@sentry/nextjs", () => ({ init }));
    await import("../instrumentation-client");
    await vi.waitFor(() => expect(init).toHaveBeenCalledTimes(1));
    const opts = init.mock.calls[0]![0];
    expect(opts.tracesSampleRate).toBeUndefined();
    expect(opts.tracesSampler).toBeUndefined();
    expect(typeof opts.beforeSend).toBe("function");
    expect(opts.sendDefaultPii).toBe(false);
    const names = ["GlobalHandlers", "Breadcrumbs", "BrowserSession", "BrowserTracing", "HttpContext", "Dedupe", "Replay"];
    expect(opts.integrations(names.map((name) => ({ name }))).map((i: { name: string }) => i.name)).toEqual([
      "GlobalHandlers",
      "HttpContext", // FX12: the page URL with its query string
      "Dedupe",
    ]);
    // canary: the browser's beforeSend runs the credential scrubber (a missing hook fails here) and keeps everything else
    const out = opts.beforeSend(
      { exception: { values: [{ type: "Error", value: "failed for jane@example.com Bearer abc.DEF-123" }] }, request: { url: "https://app.example.com/reviews/3f2b?tab=a&access_token=hunter2secret" } },
      {},
    );
    expect(out.exception.values[0].value).toBe("failed for jane@example.com Bearer <redacted>");
    expect(out.request.url).toBe("https://app.example.com/reviews/3f2b?tab=a&access_token=<redacted>");
  });
});
