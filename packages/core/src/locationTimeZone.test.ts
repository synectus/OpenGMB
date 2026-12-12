import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { auditLog, createDb, locations, posts, workspaces } from "@opengmb/db";
import { MockGoogleClient } from "./google/mock-client";
import { ThrottledGoogleClient } from "./google/throttled-client";
import { processProfileSnapshot } from "./profile/watch";
import { effectiveZone } from "./time/location-zone";
import { codeOf, makeKit, type Loc, type Org } from "./testkit";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
const mock = new MockGoogleClient();
const client = new ThrottledGoogleClient(mock, db);
const kit = makeKit(db, mock);
const { run } = kit;
let org: Org;
beforeAll(async () => {
  org = await kit.makeOrg();
  await db.update(workspaces).set({ timeZone: "America/Chicago", timeZoneSource: "manual" }).where(eq(workspaces.id, org.a));
});
afterAll(async () => {
  await kit.deactivateAll();
  await sql.end();
});

const snap = (loc: Loc) => processProfileSnapshot(db, { locationId: loc.row.id }, { client });
const setAddress = (loc: Loc, a: unknown) => {
  (mock as unknown as { locations: { name: string; storefrontAddress?: unknown }[] }).locations.find((l) => l.name === loc.google)!.storefrontAddress = a;
};
const row = async (loc: Loc) => (await db.select().from(locations).where(eq(locations.id, loc.row.id)))[0]!;
type Zone = { timeZone: string | null; timeZoneSource: string | null; effectiveTimeZone: string };

describe("a location's zone follows its address on the nightly read (this is also the backfill)", () => {
  it.each([
    [{ regionCode: "IN", administrativeArea: "Gujarat" }, "Asia/Kolkata"],
    [{ regionCode: "AU", administrativeArea: "NSW" }, "Australia/Sydney"],
    [{ regionCode: "AU", administrativeArea: "WA" }, "Australia/Perth"],
  ])("%j -> %s (client zone set by hand to Chicago), source derived, audited", async (addr, zone) => {
    const loc = await org.mkLoc(org.a); // a row that existed before the migration: both columns null
    expect(await row(loc)).toMatchObject({ timeZone: null, timeZoneSource: null });
    setAddress(loc, addr);
    await snap(loc);
    expect(await row(loc)).toMatchObject({ timeZone: zone, timeZoneSource: "derived" });
    const a = await db.select().from(auditLog).where(and(eq(auditLog.orgId, org.orgId), eq(auditLog.action, "location.time_zone_derived"), eq(auditLog.entityId, loc.row.id)));
    expect(a).toHaveLength(1);
    await snap(loc); // again: nothing changes, no second audit row
    expect(await db.select().from(auditLog).where(and(eq(auditLog.orgId, org.orgId), eq(auditLog.action, "location.time_zone_derived"), eq(auditLog.entityId, loc.row.id)))).toHaveLength(1);
  });

  it("US TX -> America/Chicago while the client's zone was not chosen by hand", async () => {
    const loc = await org.mkLoc(org.b); // org.b keeps its default zone
    setAddress(loc, { regionCode: "US", administrativeArea: "TX" });
    await snap(loc);
    expect(await row(loc)).toMatchObject({ timeZone: "America/Chicago", timeZoneSource: "derived" });
  });

  it("a client zone chosen by hand outranks a coarse state zone (El Paso in a Denver client); another country still gets its own", async () => {
    const [w] = await db.insert(workspaces).values({ orgId: org.orgId, name: `Denver ${Date.now()}`, timeZone: "America/Denver", timeZoneSource: "manual" }).returning();
    const elPaso = await org.mkLoc(w!.id);
    setAddress(elPaso, { regionCode: "US", administrativeArea: "TX", locality: "El Paso" });
    await snap(elPaso);
    expect(await row(elPaso)).toMatchObject({ timeZone: null, timeZoneSource: null });
    const list = await run<{ locations: { id: string; timeZone: string }[] }>(org.owner, "locations.list", { workspaceId: w!.id });
    expect(list.locations.find((l) => l.id === elPaso.row.id)!.timeZone).toBe("America/Denver");
    const india = await org.mkLoc(w!.id);
    setAddress(india, { regionCode: "IN", administrativeArea: "Gujarat" });
    await snap(india);
    expect(await row(india)).toMatchObject({ timeZone: "Asia/Kolkata", timeZoneSource: "derived" });
  });

  it("choosing the client's zone by hand later clears same-country derived zones and keeps other countries and manual ones", async () => {
    const [w] = await db.insert(workspaces).values({ orgId: org.orgId, name: `Later ${Date.now()}` }).returning();
    const tx = await org.mkLoc(w!.id);
    const india = await org.mkLoc(w!.id);
    const hand = await org.mkLoc(w!.id, { timeZone: "America/New_York", timeZoneSource: "manual" });
    setAddress(tx, { regionCode: "US", administrativeArea: "TX" });
    setAddress(india, { regionCode: "IN" });
    await snap(tx);
    await snap(india);
    expect(await row(tx)).toMatchObject({ timeZone: "America/Chicago", timeZoneSource: "derived" });
    await run(org.owner, "workspaces.setTimeSettings", { workspaceId: w!.id, timeZone: "America/Denver" });
    expect(await row(tx)).toMatchObject({ timeZone: null, timeZoneSource: null });
    expect(await row(india)).toMatchObject({ timeZone: "Asia/Kolkata", timeZoneSource: "derived" });
    expect(await row(hand)).toMatchObject({ timeZone: "America/New_York", timeZoneSource: "manual" });
    // and the nightly read keeps it that way
    await snap(tx);
    expect(await row(tx)).toMatchObject({ timeZone: null, timeZoneSource: null });
    // a hand-set zone anywhere (even one the address tables lack) never clears a foreign derived zone
    await run(org.owner, "workspaces.setTimeSettings", { workspaceId: w!.id, timeZone: "America/Detroit" });
    expect(await row(india)).toMatchObject({ timeZone: "Asia/Kolkata", timeZoneSource: "derived" });
    expect(await row(tx)).toMatchObject({ timeZone: null, timeZoneSource: null }); // Detroit is in the US: Texas is still ambiguous
    await run(org.owner, "workspaces.setTimeSettings", { workspaceId: w!.id, timeZone: "Pacific/Auckland" });
    expect(await row(india)).toMatchObject({ timeZone: "Asia/Kolkata", timeZoneSource: "derived" });
    // moving the client's zone to another country gives the cleared location its own zone back, at once
    expect(await row(tx)).toMatchObject({ timeZone: "America/Chicago", timeZoneSource: "derived" });
  });

  it("a hand-set client zone does not take a location's own zone: Sydney client, Perth location -> Australia/Perth", async () => {
    const [w] = await db.insert(workspaces).values({ orgId: org.orgId, name: `Syd ${Date.now()}`, timeZone: "Australia/Sydney", timeZoneSource: "manual" }).returning();
    const perth = await org.mkLoc(w!.id);
    setAddress(perth, { regionCode: "AU", administrativeArea: "WA" });
    await snap(perth);
    expect(await row(perth)).toMatchObject({ timeZone: "Australia/Perth", timeZoneSource: "derived" });
  });

  it("an address nothing is known about leaves the zone null, so the workspace's zone applies", async () => {
    const loc = await org.mkLoc(org.a);
    setAddress(loc, { regionCode: "FR", locality: "Lyon" });
    await snap(loc);
    const l = await row(loc);
    expect(l).toMatchObject({ timeZone: null, timeZoneSource: null });
    expect(effectiveZone(l.timeZone, "America/Chicago")).toBe("America/Chicago");
    const list = await run<{ locations: { id: string; timeZone: string; timeZoneSource: string | null }[] }>(org.owner, "locations.list", { workspaceId: org.a });
    expect(list.locations.find((x) => x.id === loc.row.id)).toMatchObject({ timeZone: "America/Chicago", timeZoneSource: null });
  });

  it("a derived zone follows a changed address", async () => {
    const loc = await org.mkLoc(org.a);
    setAddress(loc, { regionCode: "AU", administrativeArea: "NSW" });
    await snap(loc);
    setAddress(loc, { regionCode: "AU", administrativeArea: "WA" });
    await snap(loc);
    expect(await row(loc)).toMatchObject({ timeZone: "Australia/Perth", timeZoneSource: "derived" });
  });
});

describe("locations.timeZone.set and reset", () => {
  it("a manual zone survives a re-sync and an address change; audited; reset takes the address's zone back", async () => {
    const loc = await org.mkLoc(org.a);
    setAddress(loc, { regionCode: "AU", administrativeArea: "NSW" });
    await snap(loc);
    const out = await run<Zone>(org.owner, "locations.timeZone.set", { locationId: loc.row.id, timeZone: "Australia/Adelaide" });
    expect(out).toEqual({ locationId: loc.row.id, timeZone: "Australia/Adelaide", timeZoneSource: "manual", effectiveTimeZone: "Australia/Adelaide" });
    const set = await db.select().from(auditLog).where(and(eq(auditLog.orgId, org.orgId), eq(auditLog.action, "location.time_zone_set_manual"), eq(auditLog.entityId, loc.row.id)));
    expect(set).toHaveLength(1);
    expect(set[0]!.before).toMatchObject({ timeZone: "Australia/Sydney", source: "derived" });
    expect(set[0]!.after).toMatchObject({ timeZone: "Australia/Adelaide", source: "manual" });

    await snap(loc);
    setAddress(loc, { regionCode: "AU", administrativeArea: "WA" });
    await snap(loc);
    expect(await row(loc)).toMatchObject({ timeZone: "Australia/Adelaide", timeZoneSource: "manual" });

    const back = await run<Zone>(org.owner, "locations.timeZone.reset", { locationId: loc.row.id });
    expect(back).toMatchObject({ timeZone: "Australia/Perth", timeZoneSource: "derived", effectiveTimeZone: "Australia/Perth" });
    expect(await db.select().from(auditLog).where(and(eq(auditLog.orgId, org.orgId), eq(auditLog.action, "location.time_zone_reset"), eq(auditLog.entityId, loc.row.id)))).toHaveLength(1);
  });

  it("is refused for an unknown zone, for roles without workspace:manage, and across organizations", async () => {
    const loc = await org.mkLoc(org.a);
    expect(await codeOf(run(org.owner, "locations.timeZone.set", { locationId: loc.row.id, timeZone: "Mars/Base" }))).toBe("INVALID_INPUT");
    for (const who of [org.viewerA, org.approverA]) {
      expect(await codeOf(run(who, "locations.timeZone.set", { locationId: loc.row.id, timeZone: "UTC" }))).toBe("FORBIDDEN");
      expect(await codeOf(run(who, "locations.timeZone.reset", { locationId: loc.row.id }))).toBe("FORBIDDEN");
    }
    const other = await kit.makeOrg();
    expect(await codeOf(run(other.owner, "locations.timeZone.set", { locationId: loc.row.id, timeZone: "UTC" }))).toBe("NOT_FOUND");
    expect(await row(loc)).toMatchObject({ timeZone: null, timeZoneSource: null });
  });
});

describe("post times use the location's zone", () => {
  const csvOf = (rows: string[]) => ["location,type,summary,scheduled", ...rows].join("\n");
  type Preview = { rows: { timeZone: string; scheduledFor: string | null; errors: string[] }[] };
  it("09:00 for a Kolkata location in a workspace set to America/Chicago is 03:30 UTC (bulk drafts store it)", async () => {
    const kolkata = await org.mkLoc(org.a, { title: `Kolkata ${Date.now()}`, timeZone: "Asia/Kolkata", timeZoneSource: "manual" });
    const chicago = await org.mkLoc(org.a, { title: `Chicago ${Date.now()}` }); // no zone of its own
    const csv = csvOf([`"${kolkata.row.title}",STANDARD,Hello,2099-12-01 09:00`, `"${chicago.row.title}",STANDARD,Hello,2099-12-01 09:00`]);
    const pv = await run<Preview>(org.manager, "posts.bulkPreview", { workspaceId: org.a, csv });
    expect(pv.rows.map((r) => [r.timeZone, r.scheduledFor, r.errors])).toEqual([
      ["Asia/Kolkata", "2099-12-01T03:30:00.000Z", []],
      ["America/Chicago", "2099-12-01T15:00:00.000Z", []],
    ]);
    const made = await run<{ drafts: { postId: string }[] }>(org.manager, "posts.bulkCreateDrafts", { workspaceId: org.a, csv });
    const stored = await Promise.all(made.drafts.map(async (d) => (await db.select().from(posts).where(eq(posts.id, d.postId)))[0]!.scheduledFor!.toISOString()));
    expect(stored).toEqual(["2099-12-01T03:30:00.000Z", "2099-12-01T15:00:00.000Z"]);
  });

  it("bulk: the same wall time in Sydney and Perth is two instants, and Sydney's October daylight-saving start moves its offset", async () => {
    const syd = await org.mkLoc(org.a, { title: `Sydney ${Date.now()}`, timeZone: "Australia/Sydney", timeZoneSource: "derived" });
    const per = await org.mkLoc(org.a, { title: `Perth ${Date.now()}`, timeZone: "Australia/Perth", timeZoneSource: "derived" });
    const csv = csvOf([
      `"${syd.row.title}",STANDARD,Hello,2099-10-03 09:00`, // AEST +10
      `"${syd.row.title}",STANDARD,Hello,2099-10-05 09:00`, // after the first Sunday of October: AEDT +11
      `"${per.row.title}",STANDARD,Hello,2099-10-05 09:00`, // AWST +8
    ]);
    const pv = await run<Preview>(org.manager, "posts.bulkPreview", { workspaceId: org.a, csv });
    expect(pv.rows.map((r) => [r.timeZone, r.scheduledFor])).toEqual([
      ["Australia/Sydney", "2099-10-02T23:00:00.000Z"],
      ["Australia/Sydney", "2099-10-04T22:00:00.000Z"],
      ["Australia/Perth", "2099-10-05T01:00:00.000Z"],
    ]);
  });

  it("a recurring series keeps its location's zone; posts.get shows it per post and per location", async () => {
    const syd = await org.mkLoc(org.a, { timeZone: "Australia/Sydney", timeZoneSource: "derived" });
    type P = { id: string; timeZone: string; targets: { timeZone: string }[]; recurrence: { timeZone?: string } | null };
    const { post } = await run<{ post: P }>(org.manager, "posts.createDraft", { workspaceId: org.a, locationIds: [syd.row.id], topicType: "STANDARD", summary: `Open house ${Date.now()}.` });
    expect(post).toMatchObject({ timeZone: "Australia/Sydney", targets: [{ timeZone: "Australia/Sydney" }] });
    await run(org.manager, "posts.submit", { id: post.id });
    const when = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const r = await run<{ post: P }>(org.owner, "posts.approve", { id: post.id, scheduledFor: when, recurrence: { freq: "weekly", count: 3 } });
    expect(r.post.recurrence).toMatchObject({ timeZone: "Australia/Sydney" });
    const mixed = await org.mkLoc(org.a, { timeZone: "Asia/Kolkata", timeZoneSource: "manual" });
    const both = await run<{ post: P }>(org.manager, "posts.createDraft", { workspaceId: org.a, locationIds: [syd.row.id, mixed.row.id], topicType: "STANDARD", summary: `Mixed ${Date.now()}.` });
    expect(both.post.timeZone).toBe("America/Chicago"); // locations differ: the client's zone, one instant
  });
});
