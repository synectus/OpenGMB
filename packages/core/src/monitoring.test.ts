import { readFileSync } from "node:fs";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PgBoss } from "pg-boss";
import { and, eq, gte, inArray, like, lte, or } from "drizzle-orm";
import { createDb, errorEvents, googleApiCalls, jobRuns, limitCounters, memberships, monitorState, organizations, users } from "@opengmb/db";
import { loadActor } from "./actor";
import { executeAction } from "./executor";
import { MONITORING } from "./config/monitoring";
import { bumpCounter, utcDayKey } from "./limits/counters";
import { latestAiHealthRun } from "./monitoring/ai-health-latest";
import { isBundledPath } from "./monitoring/sanitize";
import { lastProviderAlerts } from "./monitoring/provider-failures";
import { setEmailSender } from "./email";
import {
  checkWorker,
  collectFailedJobs,
  fingerprintOf,
  googleUsage,
  jobContext,
  messageOf,
  recordError,
  recordGoogleCall,
  recordHeartbeat,
  sanitizeMessage,
  setErrorForwarder,
} from "./index";

const { db, sql } = createDb(process.env.DATABASE_URL_TEST!);
afterAll(() => sql.end());

// The messages this file's tests create (stored as "<Name>: <message>"). It deletes and reads only these.
const OWN_ERRORS = or(
  like(errorEvents.message, "%Connection to%"),
  like(errorEvents.message, "%: first"),
  like(errorEvents.message, "%: second"),
  like(errorEvents.message, "%logged only"),
  like(errorEvents.message, "%visible to platform admins only"),
  like(errorEvents.message, "%job:h2-test-fail%"),
  like(errorEvents.message, "%job:ops3-test-fail%"),
)!;
const ownErrors = () => db.select().from(errorEvents).where(OWN_ERRORS);

const sent: { to: string; subject: string; text: string }[] = [];
beforeEach(async () => {
  sent.length = 0;
  process.env.ALERT_EMAIL = "ops@example.test";
  setEmailSender(async (m) => void sent.push({ to: m.to, subject: m.subject, text: m.text }));
  // Only this file's own rows: the same tables are used by other files running at the same time (parallel files share one database).
  await db.delete(errorEvents).where(OWN_ERRORS);
  await db.delete(monitorState).where(inArray(monitorState.key, ["worker_heartbeat", "worker_down", "failed_jobs_cursor"]));
  await db.delete(googleApiCalls).where(or(and(gte(googleApiCalls.day, "2001-01-01"), lte(googleApiCalls.day, "2001-12-31")), eq(googleApiCalls.day, "2041-05-05")));
});
afterAll(() => {
  setEmailSender(null);
  delete process.env.ALERT_EMAIL;
});

const T0 = new Date("2026-10-20T10:00:00Z");
const after = (ms: number) => new Date(T0.getTime() + ms);
const boom = () => new Error("Connection to postgres://u:hunter2@db:5432/x refused for jane@acme.com");

describe("recordError (forced error)", () => {
  it("emails once per fingerprint per window, counts every repeat, and the window reopens", async () => {
    expect(await recordError(db, "web", boom(), T0)).toBe(true);
    for (let i = 1; i <= 5; i++) expect(await recordError(db, "web", boom(), after(i * 1000))).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe("ops@example.test");
    const [row] = await ownErrors();
    expect(row!.count).toBe(6);
    // canary: just inside the window still stays quiet, exactly at the window sends again
    expect(await recordError(db, "web", boom(), after(MONITORING.alertWindowMs - 1))).toBe(false);
    expect(await recordError(db, "web", boom(), after(MONITORING.alertWindowMs))).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it("a different error is its own fingerprint and alerts on its own", async () => {
    await recordError(db, "web", new Error("first"), T0);
    await recordError(db, "mcp", new Error("second"), T0);
    expect(sent).toHaveLength(2);
  });

  it("racing writers send one email", async () => {
    await Promise.all(Array.from({ length: 8 }, () => recordError(db, "worker", boom(), T0)));
    expect(sent).toHaveLength(1);
    expect((await ownErrors())[0]!.count).toBe(8);
  });

  it("FX12: stores and mails the useful message (email, host, database) and no credential", async () => {
    await recordError(db, "web", boom(), T0);
    const stored = (await ownErrors())[0]!.message;
    for (const text of [stored, sent[0]!.text]) {
      expect(text).not.toContain("hunter2"); // the database password
      expect(text).toContain("jane@acme.com"); // a customer's email stays
      expect(text).toContain("postgres://u:<redacted>@db:5432/x"); // host and database stay
    }
  });

  it("FX12: the stored row and the alert say where it happened, who, and the cause chain", async () => {
    const info = {
      name: "Error",
      message: "Connection to the sync store dropped for jane@acme.com",
      causes: [{ name: "DbError", message: "socket closed by 10.0.0.7" }],
      route: "/reviews/[id]",
      action: "reviews.approve",
      orgName: "Acme Dental",
      orgId: "11111111-2222-4333-8444-555555555555",
      userEmail: "owner@acme.com",
      url: "https://app.example.com/reviews/abc?tab=reply&token=hunter2",
    };
    expect(await recordError(db, "web", info, T0)).toBe(true);
    const row = (await ownErrors())[0]!;
    for (const text of [row.message, sent[0]!.text]) {
      expect(text).toContain("jane@acme.com");
      expect(text).toContain("caused by DbError: socket closed by 10.0.0.7");
    }
    for (const text of [row.lastContext!, sent[0]!.text]) {
      expect(text).toContain("route /reviews/[id]");
      expect(text).toContain("action reviews.approve");
      expect(text).toContain("org Acme Dental (11111111-2222-4333-8444-555555555555)");
      expect(text).toContain("user owner@acme.com");
      expect(text).toContain("https://app.example.com/reviews/abc?tab=reply&token=<redacted>");
      expect(text).not.toContain("hunter2");
    }
  });

  it("FX12: a repeat of the same bug shows its newest message and where, not the first one", async () => {
    await recordError(db, "web", { name: "Error", message: "Connection to store 1 refused for a@acme.com", route: "/a" }, T0);
    await recordError(db, "web", { name: "Error", message: "Connection to store 2 refused for b@other.org", route: "/b" }, after(1000));
    const rows = await ownErrors();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.count).toBe(2);
    expect(rows[0]!.message).toContain("b@other.org");
    expect(rows[0]!.lastContext).toContain("route /b");
  });

  it("FX12: the org is found from a location or a user's only membership", async () => {
    const actor = await owner(`lookup2-${uniq()}@example.test`);
    const [org] = await db.select().from(organizations).where(eq(organizations.id, actor.orgId));
    let seen: { orgName?: string; orgId?: string } = {};
    setErrorForwarder((_s, i) => void (seen = i));
    await recordError(db, "web", { name: "Error", message: "Connection to lookup failed", userId: actor.userId }, T0);
    setErrorForwarder(null);
    expect(seen).toMatchObject({ orgId: actor.orgId, orgName: org!.name });
  });

  it("FX12: an org name with a newline stays one line", async () => {
    expect(await recordError(db, "web", { name: "Error", message: "Connection to newline org", orgName: "Acme\nDental", orgId: "11111111-2222-4333-8444-555555555555" }, T0)).toBe(true);
    const ctx = (await ownErrors())[0]!.lastContext!;
    expect(ctx.split("\n")).toHaveLength(1);
    expect(ctx).toContain("org Acme Dental");
  });

  it("FX12: a webhooks.subscribe failure carries its target URL as scheme and host only", async () => {
    const viewer = { userId: "u", orgId: "o", role: "client_viewer", workspaceIds: [], surface: "ui", actorType: "user" } as never;
    const err = await executeAction({} as never, viewer, "webhooks.subscribe", { url: "https://hooks.example.com/secret/path-token-123?x=1" }).catch((e: unknown) => e);
    const info = (await import("./monitoring/errors")).toErrorInfo(err);
    expect(JSON.stringify(info.input)).toBe('{"url":"https://hooks.example.com/<redacted>"}');
  });

  it("FX12: the org name and the user's email are looked up from their ids", async () => {
    const actor = await owner(`lookup-${uniq()}@example.test`);
    const [org] = await db.select().from(organizations).where(eq(organizations.id, actor.orgId));
    let seen: { orgName?: string; userEmail?: string } = {};
    setErrorForwarder((_s, i) => void (seen = i));
    await recordError(db, "web", { name: "Error", message: "Connection to lookup failed", orgId: actor.orgId, userId: actor.userId }, T0);
    setErrorForwarder(null);
    expect(seen.orgName).toBe(org!.name);
    expect(seen.userEmail).toMatch(/^lookup-/);
  });

  it("without an email provider the alert is logged as [alert]", async () => {
    setEmailSender(null);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await recordError(db, "web", new Error("logged only"), T0);
    expect(log.mock.calls.some((c) => String(c[0]).startsWith("[alert] Error in web"))).toBe(true);
    log.mockRestore();
  });

  it("forwards every error to the forwarder, and a throwing forwarder never stops the count", async () => {
    const seen: string[] = [];
    setErrorForwarder((source, info) => void seen.push(`${source}:${info.name}:${info.message}`));
    await recordError(db, "worker", new Error("first"), T0);
    expect(seen).toEqual(["worker:Error:first"]);
    setErrorForwarder(() => {
      throw new Error("forwarder bug");
    });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await recordError(db, "web", new Error("second"), T0)).toBe(true);
    expect(await ownErrors()).toHaveLength(2);
    err.mockRestore();
    setErrorForwarder(null);
    await recordError(db, "web", new Error("first"), T0);
    expect(seen).toHaveLength(1);
  });

  it("fingerprint ignores digits and ids but not the message", () => {
    const a = fingerprintOf("web", { name: "Error", message: "row 17 missing" });
    expect(fingerprintOf("web", { name: "Error", message: "row 9001 missing" })).toBe(a);
    expect(fingerprintOf("web", { name: "Error", message: "row 17 gone" })).not.toBe(a);
    expect(fingerprintOf("worker", { name: "Error", message: "row 17 missing" })).not.toBe(a);
  });

  it("sanitizeMessage removes credentials only, keeps ids and emails, and caps at 4000", () => {
    const s = sanitizeMessage(
      `Bearer abc.def password=hunter2 id 123e4567-e89b-12d3-a456-426614174000 by jane@acme.com ${"x".repeat(5000)}`,
    );
    expect(s).not.toMatch(/hunter2|abc\.def/);
    expect(s).toContain("123e4567-e89b-12d3-a456-426614174000");
    expect(s).toContain("jane@acme.com");
    expect(s.length).toBeLessThanOrEqual(4000);
  });

  it("FX12: the server fingerprint separates a 404 from a 503, two functions in one file, and two React errors", () => {
    const at = (fn: string) => `Error: x\n    at ${fn} (/app/apps/web/lib/abc.ts:10:5)\n    at caller (/app/apps/web/lib/abc.ts:20:1)`;
    const f = (message: string, stack = at("one")) => fingerprintOf("web", { name: "Error", message, stack });
    expect(f("Request failed with status code 404")).not.toBe(f("Request failed with status code 503"));
    expect(f("boom", at("readThing"))).not.toBe(f("boom", at("writeThing")));
    expect(f("Minified React error #418; visit x")).not.toBe(f("Minified React error #310; visit x"));
    expect(f("Could not reply to a@acme.com (HTTP 404)")).toBe(f("Could not reply to b@other.org (HTTP 404)"));
    expect(f("row 17 missing")).toBe(f("row 9001 missing"));
  });

  it("FX12: enrichment gives up after its cap, and skips the lookup entirely for a database failure", async () => {
    const { enrichErrorInfo, isDbFailure } = await import("./monitoring/errors");
    let used = 0;
    const hang = { transaction: () => (used++, new Promise(() => {})) } as never;
    vi.useFakeTimers();
    try {
      const p = enrichErrorInfo(hang, { name: "Error", message: "x", userId: "u1" });
      await vi.advanceTimersByTimeAsync(2100);
      expect(await p).toMatchObject({ name: "Error", message: "x", userId: "u1" }); // out with the fields it had
      expect(used).toBe(1);
    } finally {
      vi.useRealTimers();
    }
    const dbDown = { name: "Error", message: "Failed query: select 1\nparams: ", userId: "u1", causes: [{ name: "PostgresError", message: "x", code: "57014" }] };
    expect(isDbFailure(dbDown)).toBe(true);
    expect(isDbFailure({ name: "Error", message: "x", causes: [{ name: "E", message: "remaining connection slots are reserved" }] })).toBe(true);
    expect(isDbFailure({ name: "Error", message: "x", code: "ECONNREFUSED" })).toBe(true);
    expect(isDbFailure({ name: "Error", message: "x", causes: [{ name: "E", message: "x", code: "08006" }] })).toBe(true);
    for (const code of ["EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "28P01", "3D000", "57P01", "57P03"]) expect(isDbFailure({ name: "Error", message: "x", code }), code).toBe(true);
    // customer words and ordinary query errors are not a database outage
    expect(isDbFailure({ name: "Error", message: "No GBP match for Liverpool Dental" })).toBe(false);
    expect(isDbFailure({ name: "DrizzleQueryError", message: "Failed query: insert ...\nparams: x", causes: [{ name: "PostgresError", message: "duplicate key value violates unique constraint", code: "23505" }] })).toBe(false);
    await enrichErrorInfo(hang, dbDown);
    expect(used).toBe(1); // no second query
  });

  it("FX12: whereLine is one line even when the org name and url hold newlines", async () => {
    const { whereLine } = await import("./monitoring/errors");
    const line = whereLine("web", { name: "E", message: "m", orgName: "Acme\r\nDental\nLtd", url: "https://x.test/a?b=1\nc" })!;
    expect(line).not.toMatch(/[\r\n]/);
    expect(line.startsWith("at: web")).toBe(true);
  });

  it("FX12 review 3: a drizzle error keeps its Postgres cause and hides the params; the fingerprint ignores the params", () => {
    const info = { name: "DrizzleQueryError", message: "Failed query: insert into review_notes (text, location_id) values ($1, $2)\nparams: Great job Bob,abc", causes: [{ name: "PostgresError", message: 'relation "review_notes" does not exist' }], stack: "Error: x\n    at addNote (/app/packages/core/src/notes.ts:10:5)" };
    const stored = messageOf(info);
    expect(stored).toContain('relation "review_notes" does not exist');
    expect(stored).toContain("caused by PostgresError");
    expect(stored).toContain("insert into review_notes");
    expect(stored).not.toContain("Great job Bob");
    const other = { ...info, message: info.message.replace("Great job Bob,abc", "Terrible service,xyz") };
    expect(fingerprintOf("web", other)).toBe(fingerprintOf("web", info));
  });

  it("FX12 review 3: only real frames count: `at async Promise.all (index N)` and a message line containing \"at \" are not frames", () => {
    const stack = (i: number, who: string) => `Error: boom\n    look at ${who} profile\n    at syncOne (/app/packages/core/src/sync.ts:10:5)\n    at async Promise.all (index ${i})\n    at async syncAll (/app/packages/core/src/sync.ts:40:3)`;
    const f = (i: number, who: string) => fingerprintOf("worker", { name: "Error", message: "boom", stack: stack(i, who) });
    expect(f(0, "Joe")).toBe(f(7, "Ann"));
    expect(f(0, "Joe")).not.toBe(fingerprintOf("worker", { name: "Error", message: "boom", stack: "Error: boom\n    at other (/app/packages/core/src/other.ts:1:1)" }));
  });

  it("FX12 review 4: our own anonymous arrows count (the same TypeError in two files is two issues); library `(<anonymous>)` frames do not", () => {
    const fp = (stack: string) => fingerprintOf("worker", { name: "TypeError", message: "Cannot read properties of undefined (reading 'id')", stack: `TypeError: x\n${stack}` });
    const a = fp("    at <anonymous> (/app/apps/worker/src/index.ts:276:9)\n    at Array.map (<anonymous>)");
    const b = fp("    at <anonymous> (/app/packages/core/src/reviews/sync.ts:88:3)\n    at Array.map (<anonymous>)");
    expect(a).not.toBe(b);
    expect(fp("    at <anonymous> (/app/apps/worker/src/index.ts:276:9)\n    at Array.map (<anonymous>)")).toBe(fp("    at <anonymous> (/app/apps/worker/src/index.ts:300:1)\n    at Array.forEach (<anonymous>)"));
  });

  it("FX12 review 5: bundled chunk frames are left out: the same bug across two deploys is one fingerprint, two routes are two (20 real Turbopack chunk names)", () => {
    const names = readFileSync(new URL("./monitoring/chunk-names.fixture.txt", import.meta.url), "utf8").split("\n").filter(Boolean);
    expect(names.length).toBe(20);
    const rot = (n: string) => n.replace(/[a-z0-9]/g, (c) => (c === "z" ? "a" : c === "9" ? "0" : String.fromCharCode(c.charCodeAt(0) + 1))); // a different build: every hash character changes
    const stack = (name: string, fn1: string, fn2: string) => `Error: x\n    at ${fn1} (/app/apps/web/.next/server/chunks/${name}:1:2)\n    at async ${fn2} (/app/apps/web/.next/server/chunks/${name}:1:9)`;
    const fp = (name: string, fn1: string, fn2: string, route: string) => fingerprintOf("web", { name: "Error", message: "boom", route, stack: stack(name, fn1, fn2) });
    for (const n of names) {
      expect(fp(n, "a", "b", "/reviews/[id]"), n).toBe(fp(rot(n), "x", "y", "/reviews/[id]"));
      expect(fp(n, "a", "b", "/reviews/[id]"), n).not.toBe(fp(n, "a", "b", "/posts/[id]"));
    }
    // frames from real source files still count
    const src = (fn: string) => fingerprintOf("worker", { name: "Error", message: "boom", stack: `Error: x\n    at ${fn} (/app/apps/worker/src/index.ts:1:1)` });
    expect(src("one")).not.toBe(src("two"));
  });

  it("FX12 last check: every branch of isBundledPath matches on its own (bare chunk names, no .next prefix)", () => {
    const names = readFileSync(new URL("./monitoring/chunk-names.fixture.txt", import.meta.url), "utf8").split("\n").filter(Boolean);
    const bare = names.filter((n) => n.endsWith("._.js"));
    expect(bare.length).toBeGreaterThan(0); // canary: the fixture still holds real ._.js chunk names
    for (const n of bare) expect(isBundledPath(n), n).toBe(true);
    expect(isBundledPath("[root-of-the-server]__125-uoxyu_udr.js")).toBe(true);
    expect(isBundledPath("/srv/build/chunks/abc.js")).toBe(true);
    expect(isBundledPath("/app/apps/web/.next/server/app/page.js")).toBe(true);
    expect(isBundledPath("https://app.example.com/_next/static/chunks/x.js")).toBe(true);
    expect(isBundledPath("webpack-internal:///./lib/x.ts")).toBe(true);
    expect(isBundledPath("/app/apps/worker/src/index.ts")).toBe(false);
    expect(isBundledPath("/app/packages/core/src/reviews/sync.ts")).toBe(false);
  });

  it("FX12 review 4: a failed query's cause code separates a unique violation from a timeout on the same SQL", () => {
    const base = { name: "DrizzleQueryError", message: "Failed query: insert into t values ($1)\nparams: x", stack: "Error: x\n    at add (/app/a.ts:1:1)" };
    const f = (code: string) => fingerprintOf("web", { ...base, causes: [{ name: "PostgresError", message: "x", code }] });
    expect(f("23505")).not.toBe(f("57014"));
    expect(f("23505")).toBe(f("23505"));
  });

  it("FX12 review 3: an invoice number is not a status code, but a status after `status code` is kept", () => {
    const f = (message: string) => fingerprintOf("web", { name: "Error", message, stack: "Error: x\n    at a (/app/a.ts:1:1)" });
    expect(f("Invoice #482 not found")).toBe(f("Invoice #517 not found"));
    expect(f("Google returned code 404")).not.toBe(f("Google returned code 503"));
  });

  it("the fingerprint is unchanged by the customer, the ids and the email in the message", () => {
    const a = fingerprintOf("web", { name: "Error", message: "Could not reply to jane@acme.com in 123e4567-e89b-12d3-a456-426614174000" });
    expect(fingerprintOf("web", { name: "Error", message: "Could not reply to bob@other.org in 99999999-e89b-12d3-a456-426614174000" })).toBe(a);
  });
});

describe("checkWorker (stopped worker)", () => {
  it("no heartbeat ever: nothing to alert", async () => {
    expect(await checkWorker(db, T0)).toBe("unknown");
    expect(sent).toHaveLength(0);
  });

  it("a fresh heartbeat is ok; a stale one alerts once per outage; a return sends one recovery", async () => {
    await recordHeartbeat(db, T0);
    expect(await checkWorker(db, after(MONITORING.workerStaleMs))).toBe("ok");
    expect(sent).toHaveLength(0);

    expect(await checkWorker(db, after(MONITORING.workerStaleMs + 1))).toBe("down-alerted");
    expect(await checkWorker(db, after(MONITORING.workerStaleMs + 60_000))).toBe("down");
    expect(await checkWorker(db, after(MONITORING.workerStaleMs + 120_000))).toBe("down");
    expect(sent.map((m) => m.subject)).toEqual(["[SynGMB] Worker is down"]);

    await recordHeartbeat(db, after(20 * 60_000));
    expect(await checkWorker(db, after(20 * 60_000 + 1000))).toBe("recovered");
    expect(await checkWorker(db, after(20 * 60_000 + 2000))).toBe("ok");
    expect(sent.map((m) => m.subject)).toEqual(["[SynGMB] Worker is down", "[SynGMB] Worker is back"]);

    // a second outage alerts again
    expect(await checkWorker(db, after(60 * 60_000))).toBe("down-alerted");
    expect(sent).toHaveLength(3);
  });
});

describe("collectFailedJobs", () => {
  it("records a job that failed for good, once, and starts from now on the first run", async () => {
    const boss = new PgBoss(process.env.DATABASE_URL_TEST!);
    await boss.start();
    const queue = "h2-test-fail";
    await boss.createQueue(queue, { retryLimit: 0 });
    await sql`delete from pgboss.job where name = ${queue}`;
    expect(await collectFailedJobs(db, new Date(Date.now() - 1000))).toBe(0);
    const id = await boss.send(queue, {}, { retryLimit: 0 });
    const [job] = await boss.fetch(queue);
    expect(job!.id).toBe(id);
    await boss.fail(queue, id!, { message: "queue exploded for acct 4242" });
    await boss.stop();
    expect(await collectFailedJobs(db)).toBe(1);
    expect(await collectFailedJobs(db)).toBe(0);
    const [row] = await db.select().from(errorEvents).where(like(errorEvents.message, `%job:${queue}%`));
    expect(row!.source).toBe("worker");
    expect(row!.message).toContain(`job:${queue}`);
    expect(sent).toHaveLength(1);
    await sql`delete from pgboss.job where name = ${queue}`;
  });
});

describe("job context (OPS3)", () => {
  const A = "11111111-2222-4333-8444-555555555555";
  const B = "66666666-7777-4888-8999-aaaaaaaaaaaa";
  it("keeps only top-level keys ending in Id whose value is a uuid", () => {
    expect(jobContext({ syncId: A, locationId: B, note: "back pain after the accident", email: "a@b.co", userId: "u-123", orgid: A, nested: { postId: A }, ids: [A] })).toBe(
      `syncId=${A}, locationId=${B}`,
    );
    // key shape: a lowercase-first word then Id, letters only, at most 40 before Id
    expect(jobContext({ Id: A, LocationId: A, location_Id: A, "a b Id": A, ["x".repeat(42) + "Id"]: A, userID: A, okId: A })).toBe(`okId=${A}`);
    expect(jobContext({ note: "x" })).toBeNull();
    expect(jobContext(null)).toBeNull();
    expect(jobContext([A])).toBeNull();
    expect(jobContext({ aId: A, bId: A, cId: A, dId: A, eId: A, fId: A, gId: A, hId: A, iId: A })!.length).toBeLessThanOrEqual(300);
  });

  it("a failed job's ids become the error row's latest context without changing the fingerprint or count", async () => {
    const boss = new PgBoss(process.env.DATABASE_URL_TEST!);
    await boss.start();
    const queue = "ops3-test-fail";
    await boss.createQueue(queue, { retryLimit: 0 });
    await sql`delete from pgboss.job where name = ${queue}`;
    expect(await collectFailedJobs(db, new Date(Date.now() - 1000))).toBe(0);
    for (const loc of [A, B]) {
      const id = await boss.send(queue, { locationId: loc, secret: "patient said back pain", reviewId: "not-a-uuid" }, { retryLimit: 0 });
      await boss.fetch(queue);
      await boss.fail(queue, id!, { message: "google exploded" });
    }
    await boss.stop();
    expect(await collectFailedJobs(db)).toBe(2);
    const rows = await db.select().from(errorEvents).where(like(errorEvents.message, "%job:ops3-test-fail%"));
    expect(rows).toHaveLength(1); // same fingerprint for both
    expect(rows[0]!.count).toBe(2);
    // the ids line (the admin MCP matches on it), then where it happened
    expect(rows[0]!.lastContext).toMatch(/^locationId=[0-9a-f-]{36}\nat: worker \| job ops3-test-fail \| location [0-9a-f-]{36}$/);
    await sql`delete from pgboss.job where name = ${queue}`;
  });
});

describe("Google usage", () => {
  it("counts per day and method and reads them back against the 300/min limit", async () => {
    // Fixed far-past dates, not T0: throttled-client tests in other files write real-time rows
    // into this shared table concurrently, and those land inside any 14-day window near today.
    const past = new Date("2001-09-09T10:00:00Z");
    const pastAfter = (ms: number) => new Date(past.getTime() + ms);
    await recordGoogleCall(db, "listReviews", past);
    await recordGoogleCall(db, "listReviews", past);
    await recordGoogleCall(db, "getLocation", past);
    await recordGoogleCall(db, "listReviews", pastAfter(86_400_000));
    const u = await googleUsage(db, pastAfter(86_400_000));
    expect(u.limitPerMinute).toBe(300);
    // googleUsage has no upper bound, so real-time rows from other files can appear; assert only on this test's days.
    const mine = u.days.filter((d) => d.day.startsWith("2001-09-"));
    expect(mine.map((d) => [d.day, d.total])).toEqual([
      ["2001-09-10", 1],
      ["2001-09-09", 3],
    ]);
    expect(mine[1]!.methods[0]).toEqual({ method: "listReviews", calls: 2 });
  });

  it("is counted by the throttled client, retries included", async () => {
    const { ThrottledGoogleClient } = await import("./google/throttled-client");
    const { MockGoogleClient } = await import("./google/mock-client");
    const { GoogleApiError } = await import("./google/errors");
    // The throttled client's own clock decides the day it counts on; a fixed far-future day keeps other files' real-time calls out of this row.
    const FIXED = Date.parse("2041-05-05T10:00:00Z");
    const mock = new MockGoogleClient();
    mock.failNext(1, () => new GoogleApiError(503, null), "listAccounts"); // first attempt fails retryably, the retry succeeds
    const c = new ThrottledGoogleClient(mock, db, { now: () => FIXED, sleep: async () => {} });
    await c.listAccounts();
    expect(mock.callCount).toBe(2);
    const rows = await db.select().from(googleApiCalls).where(and(eq(googleApiCalls.day, "2041-05-05"), eq(googleApiCalls.method, "listAccounts")));
    expect(rows.map((r) => r.calls)).toEqual([2]); // both attempts counted
  });
});

// A user who owns a new organization (shared by the monitoring.overview tests).
const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
async function owner(email: string) {
  const [org] = await db.insert(organizations).values({ name: `org-${uniq()}` }).returning();
  const id = `u-${uniq()}`;
  await db.insert(users).values({ id, name: "T", email, emailVerified: true });
  await db.insert(memberships).values({ orgId: org!.id, userId: id, role: "owner" });
  return loadActor(db, { userId: id, surface: "ui", actorType: "user" });
}

describe("monitoring.overview", () => {
  it("is refused for owners who are not platform admins, allowed for a platform admin", async () => {
    const admin = `ops-${uniq()}@example.test`;
    process.env.PLATFORM_ADMIN_EMAILS = admin;
    try {
      await recordError(db, "web", new Error("visible to platform admins only"), T0);
      const call = (a: Awaited<ReturnType<typeof owner>>) => executeAction(db, a, "monitoring.overview", {});
      await expect(call(await owner(`o-${uniq()}@example.test`))).rejects.toMatchObject({ code: "FORBIDDEN" });
      const out = (await call(await owner(admin))) as { errors: { message: string }[]; google: { limitPerMinute: number } };
      const mine = out.errors.filter((e) => e.message.includes("visible to platform admins only"));
      expect(mine).toHaveLength(1);
      expect(out.google.limitPerMinute).toBe(300);
    } finally {
      delete process.env.PLATFORM_ADMIN_EMAILS;
    }
  });
});

describe("System health: provider failures and the AI health check (FX8)", () => {
  const OP = `fx8_probe_${uniq().replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 8)}`;
  const ALERT_KEY = `limit_alert:provider:resend:billing:2098-01-01T05`;
  afterAll(async () => {
    await db.delete(limitCounters).where(like(limitCounters.kind, `%${OP}%`));
    await db.delete(monitorState).where(eq(monitorState.key, ALERT_KEY));
    await db.delete(jobRuns).where(eq(jobRuns.note, `fx8 ${OP}`));
  });

  it("platform administrators see yesterday's and today's counts by provider and payer, the last alert and the AI health run; others are refused", async () => {
    const admin = `ops-${uniq()}@example.test`;
    process.env.PLATFORM_ADMIN_EMAILS = admin;
    try {
      const now = new Date();
      const yesterday = utcDayKey(new Date(now.getTime() - 86_400_000));
      await bumpCounter(db, "provider_failure", `resend|${OP}|401|auth|platform`, yesterday, 2);
      await bumpCounter(db, "provider_failure", `resend|${OP}|429|rate_limit|customer`, utcDayKey(now), 3);
      await db.insert(monitorState).values({ key: ALERT_KEY, value: "2098-01-01T05:10:00.000Z", updatedAt: new Date() }).onConflictDoNothing();
      await db.insert(jobRuns).values({ job: "ai_health", startedAt: new Date("2098-01-01T02:45:00Z"), finishedAt: new Date("2098-01-01T02:45:03Z"), status: "ok", note: `fx8 ${OP}` });

      const call = (a: Awaited<ReturnType<typeof owner>>) => executeAction(db, a, "monitoring.overview", {});
      await expect(call(await owner(`o-${uniq()}@example.test`))).rejects.toMatchObject({ code: "FORBIDDEN" });
      const out = (await call(await owner(admin))) as {
        providerFailures: { days: { day: string; rows: { operation: string; payer: string; count: number }[] }[]; lastAlerts: { provider: string; kind: string; at: string }[] };
        aiHealth: { status: string; note: string | null } | null;
      };
      const [y, t] = out.providerFailures.days;
      expect(y!.rows.find((r) => r.operation === OP)).toMatchObject({ payer: "platform", count: 2 });
      expect(t!.rows.find((r) => r.operation === OP)).toMatchObject({ payer: "customer", count: 3 });
      expect(y!.day < t!.day).toBe(true);
      expect(out.providerFailures.lastAlerts.find((a) => a.provider === "resend" && a.kind === "billing")?.at).toBe("2098-01-01T05:10:00.000Z");
      expect(out.aiHealth).toMatchObject({ status: "ok", note: `fx8 ${OP}` });
      expect(await latestAiHealthRun(db)).toMatchObject({ note: `fx8 ${OP}` });
      expect(await lastProviderAlerts(db)).toEqual(expect.arrayContaining([expect.objectContaining({ provider: "resend", kind: "billing" })]));
    } finally {
      delete process.env.PLATFORM_ADMIN_EMAILS;
    }
  });
});

