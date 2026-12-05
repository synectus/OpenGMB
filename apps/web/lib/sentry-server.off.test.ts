import http from "node:http";
import https from "node:https";
import { describe, expect, it, vi } from "vitest";

// No DSN: the SDK module must never be imported (the factory throws if it is).
vi.mock("@sentry/nextjs", () => {
  throw new Error("must not be imported");
});

import { initWebSentry } from "./sentry-server";

describe("web server Sentry without a DSN", () => {
  it("returns false, loads no SDK and makes no outbound request", async () => {
    const httpSpy = vi.spyOn(http, "request");
    const httpsSpy = vi.spyOn(https, "request");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await initWebSentry({})).toBe(false);
    expect(await initWebSentry({ SENTRY_DSN: " " })).toBe(false);
    expect(log.mock.calls.some((c) => String(c[0]).startsWith("[startup] web: sentry=off node=v"))).toBe(true);
    expect(httpSpy).toHaveBeenCalledTimes(0);
    expect(httpsSpy).toHaveBeenCalledTimes(0);
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    vi.unstubAllGlobals();
    log.mockRestore();
  });
});
