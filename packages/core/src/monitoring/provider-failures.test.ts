import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, like } from "drizzle-orm";
import { createDb, limitCounters, monitorState } from "@opengmb/db";
import { setEmailSender } from "../email";
import {
  classifyDfsCode,
  classifyStatus,
  configureProviderEvents,
  flushProviderEvents,
  providerFailuresOn,
  recordProviderFailure,
  reportProviderFailure,
} from "./provider-failures";

const { db, sql } = createDb(process.env.DATABASE_URL_TEST!);
afterAll(() => sql.end());

// Far-future days (year 3026) so no other test file reads or clears these rows.
const DAY = "3026-11-23";
const at = (hour: number) => new Date(`${DAY}T${String(hour).padStart(2, "0")}:15:00Z`);
// Claim rows live in a namespace of their own: another file's purge (it deletes claims older than its fake now minus two days) cannot reach them.
const SCOPE = "pf1~";
const rec = (ev: Parameters<typeof recordProviderFailure>[1], deps: NonNullable<Parameters<typeof recordProviderFailure>[2]> = {}) =>
  recordProviderFailure(db, ev, { purgeScope: SCOPE, ...deps });
const OK = { provider: "anthropic", operation: "messages", status: 401, payer: "platform" } as const;

async function clean() {
  await db.delete(limitCounters).where(and(eq(limitCounters.scope, "provider_failure"), eq(limitCounters.period, DAY)));
  await db.delete(monitorState).where(like(monitorState.key, `limit_alert:provider:${SCOPE}%:${DAY}T%`));
}
beforeEach(clean);
afterAll(clean);

const counts = () => db.select().from(limitCounters).where(and(eq(limitCounters.scope, "provider_failure"), eq(limitCounters.period, DAY)));

describe("classification", () => {
  it("maps HTTP statuses", () => {
    expect(classifyStatus(401)).toBe("auth");
    expect(classifyStatus(403)).toBe("auth");
    expect(classifyStatus(402)).toBe("billing");
    expect(classifyStatus(429)).toBe("rate_limit");
    expect(classifyStatus(500)).toBe("server");
    expect(classifyStatus(529)).toBe("server");
    expect(classifyStatus(0)).toBe("network");
    expect(classifyStatus(404)).toBe("other");
  });
  it("maps DataForSEO body codes", () => {
    expect(classifyDfsCode(40100)).toBe("auth");
    expect(classifyDfsCode(40210)).toBe("billing");
    expect(classifyDfsCode(50000)).toBe("server");
    expect(classifyDfsCode(20000)).toBeNull();
  });
});

describe("recordProviderFailure", () => {
  it("counts, and alerts once per hour per kind", async () => {
    const alert = vi.fn(async () => undefined);
    await rec(OK, { now: at(10), alert });
    await rec(OK, { now: at(10), alert });
    const rows = await counts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "anthropic|messages|401|auth|platform", count: 2 });
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it("alerts again in the next UTC hour", async () => {
    const alert = vi.fn(async () => undefined);
    await rec(OK, { now: at(10), alert });
    await rec(OK, { now: at(11), alert });
    expect(alert).toHaveBeenCalledTimes(2);
  });

  it("counts a customer-paid failure but never alerts", async () => {
    const alert = vi.fn(async () => undefined);
    await rec({ ...OK, provider: "google", operation: "api", payer: "customer" }, { now: at(10), alert });
    expect(await counts()).toHaveLength(1);
    expect(alert).not.toHaveBeenCalled();
  });

  it("counts a platform rate limit but never alerts", async () => {
    const alert = vi.fn(async () => undefined);
    await rec({ ...OK, status: 429 }, { now: at(10), alert });
    expect(await counts()).toHaveLength(1);
    expect(alert).not.toHaveBeenCalled();
  });

  it("alerts on billing like on auth", async () => {
    const alert = vi.fn(async (_s: string, _t: string) => undefined);
    await rec({ ...OK, status: 402 }, { now: at(10), alert });
    expect(alert).toHaveBeenCalledTimes(1);
    // "billing" kind also carries project quota exhaustion (Google dailyLimitExceeded, RESOURCE_QUOTA_EXCEEDED), so the subject says both.
    expect(alert.mock.calls[0]![0]).toMatch(/billing or quota/);
  });

  it("never lets a key or an error body reach a counter, a monitor_state key or the alert text", async () => {
    // Built at run time so this file never holds a literal key shape (the community export scan would flag it).
    const fakeKey = ["sk-ant-", "CANARY-", "0".repeat(22)].join("");
    process.env.ANTHROPIC_API_KEY = fakeKey;
    const alerts: string[] = [];
    try {
      // The body is never passed in; the operation name must be a fixed token, so a body-like name is refused.
      await rec({ ...OK, operation: `invalid key ${fakeKey}` }, { now: at(10) });
      await rec(OK, { now: at(10), alert: async (s, t) => void alerts.push(`${s}\n${t}`) });
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
    const written = JSON.stringify([
      await db.select().from(limitCounters).where(eq(limitCounters.period, DAY)),
      await db.select().from(monitorState).where(like(monitorState.key, `limit_alert:provider:${SCOPE}%:${DAY}T%`)),
      alerts,
    ]);
    expect(written).not.toContain("CANARY");
    // Canary on the checker itself: it must have seen the provider and status.
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatch(/anthropic/);
    expect(alerts[0]).toMatch(/HTTP 401/);
    expect(JSON.stringify(await counts())).toContain("anthropic|messages|401");
  });
});

describe("alert delivery and the hourly claim", () => {
  const alertRows = () => db.select().from(monitorState).where(like(monitorState.key, `limit_alert:provider:${SCOPE}%:${DAY}T%`));

  it("keeps the hour free and warns once when no ALERT_EMAIL is set; the next failure after it is set emails", async () => {
    delete process.env.ALERT_EMAIL;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mails: string[] = [];
    setEmailSender(async (m) => void mails.push(m.subject));
    try {
      await rec(OK, { now: at(10) });
      await rec(OK, { now: at(10) });
      expect(await alertRows()).toHaveLength(0); // the hour was not consumed
      expect(await counts()).toHaveLength(1); // still counted
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toMatch(/ALERT_EMAIL is unset/);
      process.env.ALERT_EMAIL = "ops@example.test";
      await rec(OK, { now: at(10) });
    } finally {
      setEmailSender(null);
      delete process.env.ALERT_EMAIL;
      warn.mockRestore();
    }
    expect(mails).toHaveLength(1);
    expect(await alertRows()).toHaveLength(1);
  });

  it("one dead key sends one email an hour however many operations and statuses it fails on", async () => {
    const alert = vi.fn(async (_s: string, _t: string) => undefined);
    const dfs = { provider: "dataforseo", payer: "platform" } as const;
    await rec({ ...dfs, operation: "rank_check", status: 40100, kind: "auth" }, { now: at(10), alert });
    await rec({ ...dfs, operation: "keywords", status: 401 }, { now: at(10), alert });
    await rec({ ...dfs, operation: "serp", status: 403 }, { now: at(10), alert });
    expect(alert).toHaveBeenCalledTimes(1);
    expect(await counts()).toHaveLength(3); // counting stays per operation and status
    // billing is a different problem on the same provider: its own alert
    await rec({ ...dfs, operation: "rank_check", status: 40210, kind: "billing" }, { now: at(10), alert });
    expect(alert).toHaveBeenCalledTimes(2);
  });

  it("purges claim rows older than two days when it claims a new one, and keeps recent ones", async () => {
    const old = `limit_alert:provider:${SCOPE}anthropic:auth:${DAY}T01`;
    const recent = `limit_alert:provider:${SCOPE}google_places:auth:${DAY}T08`;
    await db.insert(monitorState).values([
      { key: old, value: "x", updatedAt: new Date(Date.parse(`${DAY}T10:00:00Z`) - 3 * 24 * 3_600_000) },
      { key: recent, value: "x", updatedAt: new Date(Date.parse(`${DAY}T10:00:00Z`) - 3_600_000) },
    ]);
    await rec(OK, { now: at(10), alert: async () => undefined });
    const keys = (await alertRows()).map((r) => r.key);
    expect(keys).not.toContain(old);
    expect(keys).toContain(recent);
    expect(keys).toContain(`limit_alert:provider:${SCOPE}anthropic:auth:${DAY}T10`);
  });
});

describe("log-only installs (ALERT_EMAIL unset)", () => {
  it("names the provider and kind in the warning, once per hour per provider and kind", async () => {
    delete process.env.ALERT_EMAIL;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await rec({ ...OK, provider: "google_places", status: 401 }, { now: at(12) });
      await rec({ ...OK, provider: "google_places", status: 403 }, { now: at(12) }); // same provider and kind, same hour: silent
      await rec({ ...OK, provider: "dataforseo", status: 401 }, { now: at(12) }); // other provider: warns
      await rec({ ...OK, provider: "google_places", status: 402 }, { now: at(12) }); // other kind: warns
      await rec({ ...OK, provider: "google_places", status: 401 }, { now: at(13) }); // next hour: warns again
      const lines = warn.mock.calls.map((c) => String(c[0]));
      expect(lines).toEqual([
        "[alert] google_places auth failure not emailed: ALERT_EMAIL is unset",
        "[alert] dataforseo auth failure not emailed: ALERT_EMAIL is unset",
        "[alert] google_places billing failure not emailed: ALERT_EMAIL is unset",
        "[alert] google_places auth failure not emailed: ALERT_EMAIL is unset",
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("claim purge scope", () => {
  it("purges only the claim rows of its own scope, so test files sharing one database cannot clear each other", async () => {
    const other = `limit_alert:provider:other~anthropic:auth:${DAY}T01`;
    await db.delete(monitorState).where(eq(monitorState.key, other));
    await db.insert(monitorState).values({ key: other, value: "x", updatedAt: new Date(Date.parse(`${DAY}T10:00:00Z`) - 30 * 24 * 3_600_000) });
    await rec(OK, { now: at(10), alert: async () => undefined });
    const survived = await db.select().from(monitorState).where(eq(monitorState.key, other));
    await db.delete(monitorState).where(eq(monitorState.key, other));
    expect(survived).toHaveLength(1);
  });
});

describe("reportProviderFailure (fire and forget)", () => {
  it("keeps the count when the surrounding transaction rolls back", async () => {
    configureProviderEvents(db, { now: at(10), purgeScope: SCOPE });
    await db
      .transaction(async () => {
        reportProviderFailure(OK);
        throw new Error("rollback");
      })
      .catch(() => {});
    await flushProviderEvents();
    expect((await counts())[0]?.count).toBe(1);
  });

  it("does not loop when the alert email itself fails through Resend", async () => {
    configureProviderEvents(db, { now: at(10), purgeScope: SCOPE });
    process.env.ALERT_EMAIL = "ops@example.test";
    const mails: string[] = [];
    setEmailSender(async (m) => {
      mails.push(m.text);
      reportProviderFailure({ provider: "resend", operation: "send", status: 401, payer: "platform" });
      throw new Error("Resend responded 401");
    });
    try {
      reportProviderFailure({ provider: "resend", operation: "send", status: 401, payer: "platform" });
      await flushProviderEvents();
      await flushProviderEvents();
    } finally {
      setEmailSender(null);
      delete process.env.ALERT_EMAIL;
    }
    const rows = await counts();
    expect(rows).toHaveLength(1);
    // The alert's own Resend failure is counted too (no suppression flag), but its alert is already claimed: one mail only.
    expect(rows[0]!.count).toBe(2);
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatch(/email sending itself is failing/);
  });

  it("an alert whose own mail keeps failing through Resend is bounded: one mail per provider and kind per hour", async () => {
    configureProviderEvents(db, { now: at(10), purgeScope: SCOPE });
    process.env.ALERT_EMAIL = "ops@example.test";
    let mails = 0;
    setEmailSender(async () => {
      mails++;
      reportProviderFailure({ provider: "resend", operation: "send", status: 401, payer: "platform" });
      reportProviderFailure({ provider: "resend", operation: "send", status: 402, payer: "platform" });
      throw new Error("Resend responded");
    });
    try {
      for (let i = 0; i < 5; i++) reportProviderFailure({ provider: "resend", operation: "send", status: 401, payer: "platform" });
      for (let i = 0; i < 4; i++) await flushProviderEvents();
    } finally {
      setEmailSender(null);
      delete process.env.ALERT_EMAIL;
    }
    expect(mails).toBe(2); // auth once, billing once; every other failure is only counted
  });

  it("interleaved alerts cannot leave a Resend failure uncounted (no stuck re-entrancy flag)", async () => {
    configureProviderEvents(db, { now: at(10), purgeScope: SCOPE });
    process.env.ALERT_EMAIL = "ops@example.test";
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let slow = true;
    const sent: string[] = [];
    setEmailSender(async (m) => {
      sent.push(m.subject);
      if (slow) {
        slow = false;
        await gate; // the first alert is still being emailed while other failures arrive
      }
    });
    try {
      reportProviderFailure(OK); // anthropic auth: alert in flight
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      reportProviderFailure({ provider: "resend", operation: "send", status: 401, payer: "platform" });
      reportProviderFailure({ provider: "dataforseo", operation: "rank_check", status: 40100, kind: "auth", payer: "platform" });
      release();
      await flushProviderEvents();
      await flushProviderEvents();
    } finally {
      setEmailSender(null);
      delete process.env.ALERT_EMAIL;
    }
    const kinds = (await counts()).map((r) => r.kind).sort();
    expect(kinds).toEqual(["anthropic|messages|401|auth|platform", "dataforseo|rank_check|40100|auth|platform", "resend|send|401|auth|platform"]);
    expect(sent).toHaveLength(3); // each provider alerted once; none was dropped
  });

  it("counts through a second instance of the module after the first was configured (Next.js loads instrumentation and app code separately)", async () => {
    delete (globalThis as { __syngmbProviderEvents?: unknown }).__syngmbProviderEvents;
    const boot = await import("./provider-failures"); // instrumentation's instance
    boot.configureProviderEvents(db, { now: at(10), purgeScope: SCOPE });
    vi.resetModules();
    const app = await import("./provider-failures"); // the app code's instance
    expect(app).not.toBe(boot);
    app.reportProviderFailure({ ...OK, status: 429 });
    await app.flushProviderEvents();
    expect((await counts())[0]?.count).toBe(1);
  });

  it("is a no-op before boot registers a connection and never throws", async () => {
    delete (globalThis as { __syngmbProviderEvents?: unknown }).__syngmbProviderEvents;
    vi.resetModules();
    const fresh = await import("./provider-failures");
    expect(() => fresh.reportProviderFailure(OK)).not.toThrow();
    await fresh.flushProviderEvents();
    expect(await counts()).toHaveLength(0);
  });
});

describe("providerFailuresOn", () => {
  it("returns parsed rows and throws on a malformed kind", async () => {
    await rec({ ...OK, status: 401 }, { now: at(10), alert: async () => undefined });
    await rec({ provider: "dataforseo", operation: "rank_check", status: 40210, kind: "billing", payer: "customer" }, { now: at(10) });
    const rows = await providerFailuresOn(db, DAY);
    expect(rows).toContainEqual({ provider: "anthropic", operation: "messages", status: 401, kind: "auth", payer: "platform", count: 1 });
    expect(rows).toContainEqual({ provider: "dataforseo", operation: "rank_check", status: 40210, kind: "billing", payer: "customer", count: 1 });
    await db.insert(limitCounters).values({ scope: "provider_failure", kind: "bad|row", period: DAY, count: 1 });
    await expect(providerFailuresOn(db, DAY)).rejects.toThrow(/malformed/);
  });
});
