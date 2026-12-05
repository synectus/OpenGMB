import { createServer } from "node:http";
import { afterAll, describe, expect, it, vi } from "vitest";
import * as Sentry from "@sentry/nextjs";
import { CoreError, recordError, setErrorForwarder, toErrorInfo } from "@opengmb/core";
import { initWebSentry, withoutSentryTimings } from "./sentry-server";

// recordError forwards before it touches the database, so a stub that fails is enough here (the count is not under test).
const db = {} as never;
afterAll(() => setErrorForwarder(null));

describe("web server Sentry with a DSN (fake transport)", () => {
  it("sends the test event and one scrubbed envelope for recordError, no session, no trace headers", async () => {
    process.env.SENTRY_TRACES_SAMPLE_RATE = "1"; // must not turn tracing on
    const sent: unknown[] = [];
    const send = vi.fn(async (envelope: unknown) => {
      sent.push(envelope);
      return {};
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const on = await initWebSentry(
      { SENTRY_DSN: "https://public@glitchtip.invalid/1", SOURCE_COMMIT: "abc1234def5678", SENTRY_TEST_EVENT: "1" },
      { transport: () => ({ send, flush: async () => true }) },
    );
    expect(on).toBe(true);
    expect(log.mock.calls.some((c) => String(c[0]) === `[startup] web: sentry=on release=abc1234def56 node=${process.version}`)).toBe(true);
    log.mockRestore();

    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    await recordError(db, "web", toErrorInfo(new Error("boom obs1b-web user@example.com Bearer abc.DEF-123")));
    await recordError(db, "web", { ...toErrorInfo(new CoreError("CONFLICT", 'Keyword "emergency dentist" for jane@example.com')), url: "https://app.example.com/p?tab=a&access_token=hunter2secret", input: { password: "hunter2secret", note: "keep me" }, userEmail: "owner@example.com", orgName: "Acme Dental" });
    // the cause chain: the root cause's own message reaches the envelope as its own exception value
    await recordError(db, "web", toErrorInfo(new Error("outer wrapper", { cause: new Error("root cause deep-obs1b-cause for carol@example.com") })));
    quiet.mockRestore();
    await Sentry.flush(2000);
    const text = JSON.stringify(sent);
    expect(send).toHaveBeenCalledTimes(4);
    expect(text).toContain("root cause deep-obs1b-cause for carol@example.com");
    expect(text).toContain("Sentry test event from web");
    // FX12 (owner decision, 2026-11-27): the real message of every error class arrives; only credentials are removed.
    expect(text).toContain('"type":"Error"');
    expect(text).toContain("boom obs1b-web user@example.com");
    expect(text).toContain("Keyword \\\"emergency dentist\\\"");
    expect(text).toContain("jane@example.com");
    expect(text).toContain("access_token=<redacted>");
    expect(text).toContain("keep me");
    expect(text).toContain("owner@example.com");
    expect(text).toContain("Acme Dental");
    expect(text).not.toContain("abc.DEF-123"); // a Bearer token
    expect(text).not.toContain("hunter2secret"); // a password field and an access_token query parameter
    // one issue per bug, not per customer: every forwarded error carries the stable fingerprint key
    expect(text.match(/"fingerprint":\["[0-9a-f]{16}"\]/g)?.length).toBeGreaterThanOrEqual(2);
    expect(text).not.toMatch(/"type":"sessions?"/);
    expect(text).not.toMatch(/"breadcrumbs"|"vars"/);

    const seen: Record<string, unknown> = {};
    const server = createServer((req, res) => {
      Object.assign(seen, req.headers);
      res.end("ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    await Sentry.startSpan({ name: "t" }, async () => {
      await fetch(`http://127.0.0.1:${port}/`);
    });
    server.close();
    expect(seen).not.toHaveProperty("sentry-trace");
    expect(seen).not.toHaveProperty("baggage");
  });

  // A real request cannot prove this (request sessions flush on a 60 s timer), so the Http integration's own option is asserted.
  it("turns request sessions off on the Http integration", () => {
    const http = Sentry.getClient()?.getIntegrationByName<{ name: string; serverRequestOptions?: { sessions?: boolean } }>("Http");
    expect(http).toBeDefined();
    expect(http?.serverRequestOptions?.sessions).toBe(false);
    expect(Sentry.getClient()?.getIntegrationByName("ProcessSession")).toBeUndefined();
  });

  it("does not enable tracing: no Server-Timing trace on an HTML response, no trace envelope", async () => {
    const client = Sentry.getClient()!;
    expect(client.getOptions().tracesSampleRate).toBeUndefined();
    expect(client.getOptions().tracesSampler).toBeUndefined();
    const server = createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end("<html></html>");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/`);
    await res.text();
    server.close();
    expect(res.headers.get("server-timing") ?? "").not.toMatch(/sentry-trace|baggage/);
  });

  it("keeps other Server-Timing entries", () => {
    expect(withoutSentryTimings('db;dur=5, sentry-trace;desc="abc-def-1", baggage;desc="sentry-release=x,sentry-environment=y"')).toBe("db;dur=5");
    expect(withoutSentryTimings('sentry-trace;desc="abc", baggage;desc="a=b"')).toBe("");
  });
});
