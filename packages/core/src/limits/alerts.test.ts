import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { createDb, limitCounters } from "@opengmb/db";
import { utcHourKey } from "./counters";

const { db, sql } = createDb(process.env.DATABASE_URL_TEST!);
afterAll(() => sql.end());

const where = () => and(eq(limitCounters.scope, "platform"), eq(limitCounters.kind, "event:google_org_limited"), eq(limitCounters.period, utcHourKey(new Date())));
const clean = () => db.delete(limitCounters).where(where());
beforeEach(clean);
afterAll(clean);

describe("limit events survive separate module instances (OBS1 B1)", () => {
  it("counts through a second instance of the module after the first was configured", async () => {
    delete (globalThis as { __syngmbLimitEvents?: unknown }).__syngmbLimitEvents;
    const boot = await import("./alerts"); // instrumentation's instance
    boot.configureLimitEvents(db);
    vi.resetModules();
    const app = await import("./alerts"); // the app code's instance
    expect(app).not.toBe(boot);
    app.reportLimitEvent("google_org_limited");
    await vi.waitFor(async () => expect((await db.select().from(limitCounters).where(where()))[0]?.count).toBe(1));
  });

  it("does nothing before any instance was configured", async () => {
    delete (globalThis as { __syngmbLimitEvents?: unknown }).__syngmbLimitEvents;
    vi.resetModules();
    const fresh = await import("./alerts");
    fresh.reportLimitEvent("google_org_limited");
    await new Promise((r) => setTimeout(r, 50));
    expect(await db.select().from(limitCounters).where(where())).toHaveLength(0);
  });
});
