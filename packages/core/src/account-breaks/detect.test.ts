import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { googleConnections, locations, organizations, reviewSyncs } from "@opengmb/db";
import { currentBreaks } from "./detect";
import { db, makeOrg, sql } from "../performance-fixture";

afterAll(async () => { await sql.end(); });
const H = 3_600_000;
const base = Date.UTC(2031, 6, 1, 0, 0);
const at = (h: number) => new Date(base + h * H);
const now = at(14);
const nf = (orgId: string, locationId: string, h: number) =>
  db.insert(reviewSyncs).values({ orgId, locationId, status: "failed", error: "google_location_not_found", createdAt: at(h), finishedAt: at(h) });

describe("currentBreaks", () => {
  it("reports an access-lost connection and a not-found location, nothing for a healthy org", async () => {
    const o = await makeOrg();
    const healthy = await makeOrg();
    const [conn] = await db.select().from(googleConnections).where(eq(googleConnections.orgId, o.orgId));
    await db.update(googleConnections).set({ accessLostAt: at(10) }).where(eq(googleConnections.id, conn!.id));
    for (const h of [0, 4, 8]) await nf(o.orgId, o.locB.id, h);
    const [org] = await db.select().from(organizations).where(eq(organizations.id, o.orgId));

    const mine = await currentBreaks(db, now, { orgIds: [o.orgId, healthy.orgId] });
    console.log(`[account-breaks] ${mine.length} current breaks for 2 orgs`);
    expect(mine.length).toBeGreaterThan(0);
    const lost = mine.find((b) => b.kind === "google_access_lost");
    const missing = mine.find((b) => b.kind === "google_location_not_found");
    expect(mine).toHaveLength(2);
    expect(lost).toMatchObject({
      orgId: o.orgId, orgName: org!.name, subjectId: conn!.id, googleEmail: conn!.googleAccountEmail, activeLocations: 3,
    });
    expect(lost!.episodeAt.getTime()).toBe(at(10).getTime());
    expect(missing).toMatchObject({
      orgId: o.orgId, orgName: org!.name, subjectId: o.locB.id, locationName: "Other Co", googleEmail: conn!.googleAccountEmail, streak: 3,
    });
    expect(missing!.episodeAt.getTime()).toBe(at(0).getTime());
    expect(mine.filter((b) => b.orgId === healthy.orgId)).toEqual([]);
  });
  it("a lost connection with no active location is not a break", async () => {
    const o = await makeOrg();
    await db.update(googleConnections).set({ accessLostAt: at(10) }).where(eq(googleConnections.orgId, o.orgId));
    expect(await currentBreaks(db, now, { orgIds: [o.orgId] })).toHaveLength(1);
    await db.update(locations).set({ status: "inactive" }).where(eq(locations.orgId, o.orgId));
    expect(await currentBreaks(db, now, { orgIds: [o.orgId] })).toEqual([]);
  });
});
