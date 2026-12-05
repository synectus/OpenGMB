import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { locations, reviewSyncs } from "@opengmb/db";
import { locationsNotFoundAmong, locationsNotFoundStreak } from "./not-found";
import { db, makeOrg, sql } from "../performance-fixture";

afterAll(async () => { await sql.end(); });
const t = (n: number) => new Date(Date.UTC(2031, 0, 1, 0, n));
const sync = (orgId: string, locationId: string, status: "pending" | "done" | "failed", error: string | null, n: number) =>
  db.insert(reviewSyncs).values({ orgId, locationId, status, error, createdAt: t(n), finishedAt: status === "pending" ? null : t(n) });

describe("locationsNotFoundAmong", () => {
  it("lists active locations whose newest settled sync failed with not found, only among the ids given, and clears on a later success", async () => {
    const o = await makeOrg();
    const [a, b, c, off] = [o.locA1, o.locA2, o.locB, o.locAOff];
    await sync(o.orgId, a.id, "failed", "google_location_not_found", 1);
    await sync(o.orgId, a.id, "pending", null, 2); // a queued retry does not hide it
    await sync(o.orgId, b.id, "failed", "google_location_not_found", 1);
    await sync(o.orgId, b.id, "done", null, 2); // recovered
    await sync(o.orgId, c.id, "failed", "google_location_not_found", 1); // another workspace
    await sync(o.orgId, off.id, "failed", "google_location_not_found", 1); // inactive
    const names = (await locationsNotFoundAmong(db, [a.id, b.id, off.id])).map((r) => r.name);
    expect(names).toEqual(["Acme Dental"]);
    expect((await locationsNotFoundAmong(db, [a.id, b.id, c.id])).map((r) => r.name)).toEqual(["Acme Dental", "Other Co"]);
    expect(await locationsNotFoundAmong(db, [])).toEqual([]);
    await sync(o.orgId, a.id, "done", null, 3);
    expect(await locationsNotFoundAmong(db, [a.id])).toEqual([]);
    await db.update(locations).set({ title: "" }).where(eq(locations.id, c.id));
    expect((await locationsNotFoundAmong(db, [c.id])).map((r) => r.name)).toEqual([c.name]);
  });
  it("another error code does not count", async () => {
    const o = await makeOrg();
    await sync(o.orgId, o.locA1.id, "failed", "location_inactive", 1);
    expect(await locationsNotFoundAmong(db, [o.locA1.id])).toEqual([]);
  });
});

// FB1: the streak definition behind the break email. Times are hours after a fixed instant.
const H = 3_600_000;
const base = Date.UTC(2031, 5, 1, 0, 0);
const at = (hours: number) => new Date(base + hours * H);
const NF = "google_location_not_found";
const syncAt = (orgId: string, locationId: string, status: "pending" | "done" | "failed", error: string | null, hours: number) =>
  db.insert(reviewSyncs).values({ orgId, locationId, status, error, createdAt: at(hours), finishedAt: status === "pending" ? null : at(hours) });
const now = at(14);
const streakFor = async (orgId: string) => (await locationsNotFoundStreak(db, { now })).filter((r) => r.orgId === orgId);
let checked = 0;

describe("locationsNotFoundStreak", () => {
  it("needs 3 settled not-found failures; the row carries the streak and the first failure's time", async () => {
    const o = await makeOrg();
    const loc = o.locA1;
    await syncAt(o.orgId, loc.id, "failed", NF, 0);
    await syncAt(o.orgId, loc.id, "failed", NF, 3);
    expect(await streakFor(o.orgId)).toEqual([]);
    await syncAt(o.orgId, loc.id, "failed", NF, 7);
    const rows = await streakFor(o.orgId);
    checked += 1;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ orgId: o.orgId, locationId: loc.id, workspaceId: loc.workspaceId, streak: 3, connectionId: loc.connectionId });
    expect(rows[0]!.since.getTime()).toBe(at(0).getTime());
  });
  it("three quick manual syncs do not count; a 4th failure 6 hours after the first does", async () => {
    const o = await makeOrg();
    const loc = o.locA1;
    for (const m of [0, 5, 10]) await db.insert(reviewSyncs).values({ orgId: o.orgId, locationId: loc.id, status: "failed", error: NF, createdAt: new Date(base + m * 60_000), finishedAt: new Date(base + m * 60_000) });
    // the sweep runs 30 minutes after the manual syncs: the run is only 30 minutes old
    expect((await locationsNotFoundStreak(db, { now: new Date(base + 30 * 60_000) })).filter((r) => r.orgId === o.orgId)).toEqual([]);
    await syncAt(o.orgId, loc.id, "failed", NF, 6);
    // 6 hours after the first failure, with a 4th failure: now it counts
    expect((await locationsNotFoundStreak(db, { now: at(6) })).filter((r) => r.orgId === o.orgId)).toHaveLength(1);
    checked += 1;
  });
  it("since is the first failure after the last good sync", async () => {
    const o = await makeOrg();
    const loc = o.locA1;
    await syncAt(o.orgId, loc.id, "failed", NF, 0);
    await syncAt(o.orgId, loc.id, "done", null, 2);
    await syncAt(o.orgId, loc.id, "failed", NF, 4);
    await syncAt(o.orgId, loc.id, "failed", NF, 6);
    await syncAt(o.orgId, loc.id, "failed", NF, 10);
    const rows = await streakFor(o.orgId);
    checked += 1;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.since.getTime()).toBe(at(4).getTime());
  });
  it("a newest settled sync with another error gives no row", async () => {
    const o = await makeOrg();
    await syncAt(o.orgId, o.locA1.id, "failed", NF, 0);
    await syncAt(o.orgId, o.locA1.id, "failed", NF, 4);
    await syncAt(o.orgId, o.locA1.id, "failed", "google_access_lost", 8);
    expect(await streakFor(o.orgId)).toEqual([]);
    checked += 1;
  });
  it("an inactive location gives no row", async () => {
    const o = await makeOrg();
    for (const h of [0, 4, 8]) await syncAt(o.orgId, o.locAOff.id, "failed", NF, h);
    expect(await streakFor(o.orgId)).toEqual([]);
    checked += 1;
  });
  it("pending syncs are ignored", async () => {
    const o = await makeOrg();
    for (const h of [0, 4, 8]) await syncAt(o.orgId, o.locA1.id, "failed", NF, h);
    await syncAt(o.orgId, o.locA1.id, "pending", null, 9);
    expect(await streakFor(o.orgId)).toHaveLength(1);
    checked += 1;
  });
  it("a stale run (newest not-found failure older than 24 hours) gives no row", async () => {
    const o = await makeOrg();
    for (const h of [0, 4, 8]) await syncAt(o.orgId, o.locA1.id, "failed", NF, h);
    expect((await locationsNotFoundStreak(db, { now: at(14) })).filter((r) => r.orgId === o.orgId)).toHaveLength(1);
    expect((await locationsNotFoundStreak(db, { now: at(31) })).filter((r) => r.orgId === o.orgId)).toHaveLength(1); // newest is 23 h old
    expect((await locationsNotFoundStreak(db, { now: at(33) })).filter((r) => r.orgId === o.orgId)).toEqual([]); // 25 h old
    checked += 1;
  });
  it("fail on zero: the describe looked at locations", () => {
    console.log(`[not-found] ${checked} locations checked`);
    expect(checked).toBeGreaterThan(0);
  });
});
