// FX11: a location Google cannot find is backed off. Fails on zero: every fan-out must queue the canary location.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createDb, reviewSyncs } from "@opengmb/db";
import { ensureQueues } from "../jobs";
import { CUSTOMER_MEDIA_SCAN_QUEUE, enqueueCustomerMediaScans } from "../media/customer";
import { enqueueNightlySnapshots, PERFORMANCE_SNAPSHOT_QUEUE } from "../performance/snapshot";
import { enqueueNightlyProfileSnapshots, PROFILE_SNAPSHOT_QUEUE } from "../profile/watch";
import { enqueueScheduledReviewSyncs, REVIEW_SYNC_QUEUE } from "./sync";
import { GOOGLE_NOT_FOUND_CODE as NF, locationsInNotFoundBackoff, locationsNotFoundStreak } from "./not-found";
import { MockGoogleClient } from "../google/mock-client";
import { makeKit } from "../testkit";
import { REVIEWS_CONFIG } from "../config/reviews";
import { GOOGLE_RETRY } from "../config/google-retry";
import { ACCOUNT_BREAKS } from "../config/account-breaks";
import { currentBreaks } from "../account-breaks/detect";

const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql: client } = createDb(url);
const kit = makeKit(db, new MockGoogleClient());
const H = 3_600_000;
const now = new Date();
const ago = (hours: number) => new Date(now.getTime() - hours * H);

type KitOrg = Awaited<ReturnType<typeof kit.makeOrg>>;
beforeAll(async () => {
  await ensureQueues(url!, [REVIEW_SYNC_QUEUE, PERFORMANCE_SNAPSHOT_QUEUE, PROFILE_SNAPSHOT_QUEUE, CUSTOMER_MEDIA_SCAN_QUEUE]);
});
afterAll(async () => {
  await kit.deactivateAll();
  await client.end();
});

/** Every test gets its own org, so an assertion can only be satisfied by that test's own locations. */
const setup = async () => {
  const org: KitOrg = await kit.makeOrg();
  const orgId = org.orgId;
  const newLoc = async () => (await org.mkLoc(org.a)).row.id;
  const run = (locationId: string, status: "done" | "failed", error: string | null, hoursAgo: number) =>
    db.insert(reviewSyncs).values({ orgId, locationId, status, error, createdAt: ago(hoursAgo), finishedAt: ago(hoursAgo) });
  /** 3 not-found runs, the first 30 hours ago and the newest `newestHoursAgo` ago. */
  const streak = async (locationId: string, newestHoursAgo: number) => {
    await run(locationId, "failed", NF, 30);
    await run(locationId, "failed", NF, (30 + newestHoursAgo) / 2);
    await run(locationId, "failed", NF, newestHoursAgo);
  };
  return { org, orgId, newLoc, run, streak };
};
const jobsFor = async (queue: string, locationId: string) =>
  (await db.execute(sql`select 1 from pgboss.job where name = ${queue} and data->>'locationId' = ${locationId}`)).length;
const pendingFor = async (locationId: string) =>
  (await db.select().from(reviewSyncs).where(eq(reviewSyncs.locationId, locationId))).filter((r) => r.status === "pending").length;

// Gated: jobs that call Google through the same account-scoped path as the review sync (accounts/X/locations/Y).
// Customer media does (`${googleAccountName}/${googleLocationId}`), so it is gated.
const gated = (orgId: string) => [
  { name: "customer media", run: () => enqueueCustomerMediaScans(db, { orgId }), queued: (l: string) => jobsFor(CUSTOMER_MEDIA_SCAN_QUEUE, l) },
];
// Not gated: location-only reads. A stale account name can 404 reviews while these still work, and the profile snapshot
// feeds locations.primary_category (OM3 healthcare lock), so it must keep running.
const ungated = (orgId: string) => [
  { name: "performance", run: () => enqueueNightlySnapshots(db, { orgIds: [orgId] }), queued: (l: string) => jobsFor(PERFORMANCE_SNAPSHOT_QUEUE, l) },
  { name: "profile snapshot", run: () => enqueueNightlyProfileSnapshots(db, { orgId }), queued: (l: string) => jobsFor(PROFILE_SNAPSHOT_QUEUE, l) },
];

describe("not-found backoff", () => {
  it("config: the probe lands inside FB1's recent-failure window even if one schedule tick is missed (derived, not hard-coded)", () => {
    // The slowest normal sync settles after the per-org stagger plus every rate-limit deferral (capped each).
    let deferralSec = 0;
    for (let i = 0; i < GOOGLE_RETRY.maxAttempts; i++) deferralSec += Math.min(GOOGLE_RETRY.baseDelaySec * GOOGLE_RETRY.backoffFactor ** i, GOOGLE_RETRY.maxDelaySec);
    const slackHours = (GOOGLE_RETRY.maxStaggerSeconds + deferralSec) / 3600;
    expect(REVIEWS_CONFIG.syncCron).toBe(`15 */${REVIEWS_CONFIG.syncIntervalHours} * * *`);
    expect(REVIEWS_CONFIG.notFoundBackoffHours + 2 * REVIEWS_CONFIG.syncIntervalHours + slackHours).toBeLessThan(ACCOUNT_BREAKS.recentFailureHours);
  });

  it("FB1: a streak whose newest failure is backoff + two ticks old (one tick missed) is still a current break", async () => {
    const t = await setup();
    const l = await t.newLoc();
    const worst = REVIEWS_CONFIG.notFoundBackoffHours + 2 * REVIEWS_CONFIG.syncIntervalHours;
    await t.streak(l, worst);
    expect((await locationsNotFoundStreak(db, { now })).some((r) => r.locationId === l)).toBe(true);
    const breaks = await currentBreaks(db, now, { orgIds: [t.orgId] });
    expect(breaks.filter((b) => b.kind !== "google_access_lost")).toHaveLength(1);
  });

  it("canary: with no backed-off location every fan-out queues the location", async () => {
    const t = await setup();
    const l = await t.newLoc();
    for (const j of [...gated(t.orgId), ...ungated(t.orgId)]) {
      await j.run();
      expect(await j.queued(l), `${j.name}: canary must be queued`).toBeGreaterThan(0);
    }
    await enqueueScheduledReviewSyncs(db, { orgIds: [t.orgId] });
    expect(await pendingFor(l)).toBe(1);
    expect((await locationsInNotFoundBackoff(db)).has(l)).toBe(false);
  });

  it("a streak location is skipped by customer media (same account-scoped path) and counted; location-only jobs still run", async () => {
    const t = await setup();
    const l = await t.newLoc();
    await t.streak(l, 3);
    expect((await locationsInNotFoundBackoff(db)).has(l)).toBe(true);
    for (const j of gated(t.orgId)) {
      const r = (await j.run()) as { skippedNotFound: number; enqueued: number };
      expect(await j.queued(l), `${j.name}: streak location must be skipped`).toBe(0);
      expect(r).toMatchObject({ skippedNotFound: 1, enqueued: 0 });
    }
    for (const j of ungated(t.orgId)) {
      await j.run();
      expect(await j.queued(l), `${j.name}: location-only job keeps running`).toBeGreaterThan(0);
    }
  });

  it("the review sync of a streak location runs only when its newest settled sync is notFoundBackoffHours old", async () => {
    const t = await setup();
    const young = await t.newLoc();
    await t.streak(young, REVIEWS_CONFIG.notFoundBackoffHours - 1); // one hour short: still skipped
    const r1 = await enqueueScheduledReviewSyncs(db, { orgIds: [t.orgId] });
    expect(await pendingFor(young)).toBe(0);
    expect(r1).toMatchObject({ queued: 0, skippedNotFound: 1 });
    const due = await t.newLoc();
    await t.streak(due, REVIEWS_CONFIG.notFoundBackoffHours); // exactly the backoff: runs
    const r2 = await enqueueScheduledReviewSyncs(db, { orgIds: [t.orgId] });
    expect(await pendingFor(due)).toBe(1);
    expect(await pendingFor(young)).toBe(0);
    expect(r2).toMatchObject({ queued: 1, skippedNotFound: 1 });
  });

  it("a manual Sync now through the reviews.sync action is never blocked", async () => {
    const t = await setup();
    const l = await t.newLoc();
    await t.streak(l, 3);
    expect((await locationsInNotFoundBackoff(db)).has(l)).toBe(true);
    const out = await kit.run<{ syncs: { locationId: string }[] }>(t.org.owner, "reviews.sync", { workspaceId: t.org.a });
    expect(out.syncs.map((s) => s.locationId)).toEqual([l]);
    expect(await pendingFor(l)).toBe(1);
  });

  it("a done sync ends the backoff at once", async () => {
    const t = await setup();
    const l = await t.newLoc();
    await t.streak(l, 3);
    expect((await locationsInNotFoundBackoff(db)).has(l)).toBe(true);
    await t.run(l, "done", null, 1);
    expect((await locationsInNotFoundBackoff(db)).has(l)).toBe(false);
    for (const j of [...gated(t.orgId), ...ungated(t.orgId)]) {
      await j.run();
      expect(await j.queued(l), `${j.name}: recovered location is scheduled again`).toBeGreaterThan(0);
    }
    await enqueueScheduledReviewSyncs(db, { orgIds: [t.orgId] });
    expect(await pendingFor(l)).toBe(1);
  });

  it("only 1 or 2 not-found runs, or a streak under 6 hours, is not backed off", async () => {
    const t = await setup();
    const one = await t.newLoc();
    await t.run(one, "failed", NF, 30);
    const two = await t.newLoc();
    await t.run(two, "failed", NF, 30);
    await t.run(two, "failed", NF, 3);
    const quick = await t.newLoc();
    for (const h of [5, 4, 3]) await t.run(quick, "failed", NF, h); // run began 5 hours ago
    const mixed = await t.newLoc();
    await t.run(mixed, "failed", NF, 30);
    await t.run(mixed, "failed", "location_inactive", 20);
    await t.run(mixed, "failed", NF, 10);
    const set = await locationsInNotFoundBackoff(db);
    for (const l of [one, two, quick, mixed]) expect(set.has(l)).toBe(false);
    for (const j of gated(t.orgId)) {
      const r = (await j.run()) as { skippedNotFound: number };
      expect(r.skippedNotFound).toBe(0);
      for (const l of [one, two, quick, mixed]) expect(await j.queued(l)).toBeGreaterThan(0);
    }
  });
});
