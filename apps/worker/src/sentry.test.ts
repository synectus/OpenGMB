import { afterAll, describe, expect, it, vi } from "vitest";
import * as Sentry from "@sentry/node";
import { createDb, errorEvents } from "@opengmb/db";
import { like } from "drizzle-orm";
import { CoreError, recordError, setErrorForwarder, toErrorInfo } from "@opengmb/core";
import { initSentry } from "./sentry";

const { db, sql } = createDb(process.env.DATABASE_URL_TEST!);
afterAll(async () => {
  setErrorForwarder(null);
  await db.delete(errorEvents).where(like(errorEvents.message, "%obs1b-worker%"));
  await sql.end();
});

const DSN = "https://public@glitchtip.invalid/1";

describe("worker Sentry with a DSN (fake transport)", () => {
  it("sends one scrubbed envelope for recordError, plus the test event", async () => {
    const sent: unknown[] = [];
    const send = vi.fn(async (envelope: unknown) => {
      sent.push(envelope);
      return {};
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const on = await initSentry(
      "worker",
      { SENTRY_DSN: DSN, SOURCE_COMMIT: "abc1234def5678", SENTRY_TEST_EVENT: "1" },
      { transport: () => ({ send, flush: async () => true }) },
    );
    expect(on).toBe(true);
    expect(log.mock.calls.some((c) => String(c[0]) === `[startup] worker: sentry=on release=abc1234def56 node=${process.version}`)).toBe(true);
    log.mockRestore();

    const e = new Error("boom obs1b-worker user@example.com Bearer abc.DEF-123");
    await recordError(db, "worker", toErrorInfo(e));
    await recordError(db, "worker", { ...toErrorInfo(new CoreError("CONFLICT", 'Keyword "emergency dentist" obs1b-worker for jane@example.com')), url: "https://app.example.com/p?tab=a&access_token=hunter2secret", input: { password: "hunter2secret", note: "keep me" }, userEmail: "owner@example.com", orgName: "Acme Dental" });
    await Sentry.flush(2000);

    const text = JSON.stringify(sent);
    expect(send).toHaveBeenCalledTimes(3);
    expect(text).toContain("Sentry test event from worker");
    // FX12 (owner decision, 2026-11-27): the real message of every error class arrives; only credentials are removed.
    expect(text).toContain('"type":"Error"');
    expect(text).toContain("boom obs1b-worker user@example.com");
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
    // tsx keeps .ts paths and line numbers, so no source-map upload is needed
    const frames = [...text.matchAll(/"filename":"([^"]+)"[^}]*?"lineno":(\d+)/g)];
    expect(frames.some((m) => m[1]!.endsWith(".ts") && Number(m[2]) > 0)).toBe(true);
  });

  // A real request cannot prove this: request sessions are only flushed by a 60 s timer the test cannot reach (a canary run with
  // the option unset showed no session item either). So the Http integration's own option is asserted instead.
  it("turns request sessions off on the Http integration, and tracing stays off even with SENTRY_TRACES_SAMPLE_RATE set", async () => {
    process.env.SENTRY_TRACES_SAMPLE_RATE = "1";
    await initSentry("worker", { SENTRY_DSN: DSN }, { transport: () => ({ send: async () => ({}), flush: async () => true }) });
    const http = Sentry.getClient()?.getIntegrationByName<{ name: string; serverRequestOptions?: { sessions?: boolean } }>("Http");
    expect(http).toBeDefined();
    expect(http?.serverRequestOptions?.sessions).toBe(false);
    expect(Sentry.getClient()?.getIntegrationByName("ProcessSession")).toBeUndefined();
    expect(Sentry.getClient()?.getOptions().tracesSampleRate).toBeUndefined();
  });

  it("adds no trace headers to outgoing requests", async () => {
    const seen: Record<string, string> = {};
    const server = (await import("node:http")).createServer((req, res) => {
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
});
