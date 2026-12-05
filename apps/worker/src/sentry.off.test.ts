import http from "node:http";
import https from "node:https";
import { describe, expect, it, vi } from "vitest";

// No DSN: the SDK module must never be imported (the factory throws if it is).
vi.mock("@sentry/node", () => {
  throw new Error("must not be imported");
});

import { createDb } from "@opengmb/db";
import { recordError, setErrorForwarder, toErrorInfo } from "@opengmb/core";
import { initSentry } from "./sentry";

describe("worker Sentry without a DSN", () => {
  it("returns false, loads no SDK and makes no outbound request", async () => {
    const httpSpy = vi.spyOn(http, "request");
    const httpsSpy = vi.spyOn(https, "request");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await initSentry("worker", {})).toBe(false);
    expect(await initSentry("worker", { SENTRY_DSN: "  " })).toBe(false);
    expect(log.mock.calls.some((c) => String(c[0]).startsWith("[startup] worker: sentry=off node=v"))).toBe(true);
    const { db, sql } = createDb(process.env.DATABASE_URL_TEST!);
    setErrorForwarder(null);
    await recordError(db, "worker", toErrorInfo(new Error("obs1b no-dsn probe")));
    await sql.end();
    expect(httpSpy).toHaveBeenCalledTimes(0);
    expect(httpsSpy).toHaveBeenCalledTimes(0);
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    vi.unstubAllGlobals();
    log.mockRestore();
  });
});
