import { afterAll, describe, expect, it, vi } from "vitest";
import { createDb, postTargets, posts, profileChanges, reviewReplies, reviews } from "@opengmb/db";
import { MockGoogleClient } from "./google/mock-client";
import { makeKit, uniq, type Loc, type Org } from "./testkit";

// FX10: with a group or location in the scope switcher, Home's counts are the numbers the linked pages show.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
const kit = makeKit(db, new MockGoogleClient());
const { run } = kit;

afterAll(async () => {
  await kit.deactivateAll();
  await sql.end();
});

type Counts = {
  approvals: { total: number; reply: number };
  reviews: { negative: number; other: number; total: number };
  changes: number;
  proposals: number;
  failed: { reply: number; post: number; total: number };
  total: number;
};
type Queue = { counts: Counts; items: { kind: string; locationId: string | null; subject: string }[]; locations: { id: string }[] };
const empty = { fields: {}, attributes: {} };
let seq = 0;

async function review(loc: Loc, rating = 2) {
  const at = new Date(Date.UTC(2026, 9, 1, 9, seq % 60));
  const [r] = await db
    .insert(reviews)
    .values({
      orgId: loc.row.orgId,
      workspaceId: loc.row.workspaceId,
      locationId: loc.row.id,
      googleReviewName: `${loc.parent}/reviews/${uniq()}-${seq++}`,
      starRating: rating,
      comment: "Waited far too long.",
      createTime: at,
      updateTime: at,
    })
    .returning();
  return r!;
}
async function reply(org: Org, r: { id: string; orgId: string; workspaceId: string }, status: "pending_approval" | "failed") {
  await db.insert(reviewReplies).values({
    orgId: r.orgId,
    workspaceId: r.workspaceId,
    reviewId: r.id,
    revision: 1,
    body: "Thank you for telling us.",
    status,
    createdBy: org.ownerId,
    createdSurface: "ui",
    submittedAt: new Date(),
    failureReason: status === "failed" ? "google_writes_disabled" : null,
  });
}
async function failedPost(org: Org, loc: Loc) {
  const [p] = await db.insert(posts).values({ orgId: org.orgId, workspaceId: loc.row.workspaceId, createdBy: org.ownerId, createdSurface: "ui", topicType: "STANDARD", summary: "p", status: "failed" }).returning();
  await db.insert(postTargets).values({ postId: p!.id, orgId: org.orgId, locationId: loc.row.id, status: "failed", error: "x" });
}
const change = (org: Org, loc: Loc, n: number) =>
  db.insert(profileChanges).values(
    Array.from({ length: n }, () => ({ orgId: org.orgId, locationId: loc.row.id, source: "nightly" as const, fieldPaths: ["websiteUri"], before: empty, after: empty })),
  );

async function fixture() {
  const org = await kit.makeOrg();
  const one = await org.mkLoc(org.a);
  const two = await org.mkLoc(org.a);
  // Location one: 2 reviews to answer, 1 failed reply, 1 open change. Location two: 3 reviews to answer, 2 changes, 1 reply waiting for approval.
  await review(one);
  await review(one, 5);
  await reply(org, await review(one), "failed");
  await change(org, one, 1);
  for (let i = 0; i < 3; i++) await review(two);
  await reply(org, await review(two), "pending_approval");
  await change(org, two, 2);
  await failedPost(org, two);
  const g = (await run(org.manager, "locationGroups.create", { workspaceId: org.a, name: `Group ${uniq()}` })) as { group: { id: string } };
  await run(org.manager, "locationGroups.setMembers", { groupId: g.group.id, locationIds: [one.row.id] });
  return { org, one, two, groupId: g.group.id };
}

describe("attention counts narrowed by location or group (FX10)", () => {
  it("a location scope's counts equal what the linked pages show", async () => {
    const { org, one, two } = await fixture();
    const whole = await run<Counts>(org.owner, "attention.counts", { workspaceId: org.a });
    expect(whole.reviews.total).toBe(2 + 3); // canary: the client-wide numbers include both locations
    expect(whole.changes).toBe(3);

    const c = await run<Counts>(org.owner, "attention.counts", { workspaceId: org.a, locationIds: [one.row.id] });
    // Reviews card -> /reviews?replied=no for that location (the page counts a failed reply as needing you too).
    const list = await run<{ items: unknown[] }>(org.owner, "reviews.list", { locationIds: [one.row.id], replied: false, limit: 100 });
    expect(c.reviews.total + c.failed.reply).toBe(list.items.length);
    expect(c.reviews.total).toBe(2);
    expect(c.failed.reply).toBe(1);
    // Changes card -> /locations/alerts for that location.
    const alerts = await run<{ total: number }>(org.owner, "profile.changes.list", { workspaceId: org.a, locationId: one.row.id, status: "open", limit: 1 });
    expect(c.changes).toBe(alerts.total);
    expect(c.changes).toBe(1);
    // The other location is its own numbers.
    const other = await run<Counts>(org.owner, "attention.counts", { workspaceId: org.a, locationIds: [two.row.id] });
    expect(other.reviews.total).toBe(3);
    expect(other.changes).toBe(2);
  });

  it("a group scope narrows the same way, and the queue's items and counts agree", async () => {
    const { org, one, groupId } = await fixture();
    const c = await run<Counts>(org.owner, "attention.counts", { workspaceId: org.a, groupId });
    const alerts = await run<{ total: number }>(org.owner, "profile.changes.list", { workspaceId: org.a, groupId, status: "open", limit: 1 });
    expect(c.changes).toBe(alerts.total);
    expect(c.reviews.total).toBe(2);
    const q = await run<Queue>(org.owner, "attention.queue", { workspaceId: org.a, groupId });
    expect(q.counts).toEqual(c);
    const located = q.items.filter((i) => i.locationId !== null);
    expect(located.length).toBeGreaterThan(0); // canary: the items are not empty
    expect(located.every((i) => i.locationId === one.row.id)).toBe(true);
  });

  it("approvals and failed posts narrow like the approval page does (same numbers as approvals.counts with the same narrowing)", async () => {
    const { org, one, two, groupId } = await fixture();
    const whole = await run<Counts>(org.owner, "attention.counts", { workspaceId: org.a });
    expect(whole.approvals.total).toBe(1); // canary: the reply waiting at location two
    expect(whole.failed.post).toBe(1);
    for (const [narrow, expected] of [
      [{ locationIds: [one.row.id] }, 0],
      [{ locationIds: [two.row.id] }, 1],
      [{ groupId }, 0],
    ] as const) {
      const c = await run<Counts>(org.owner, "attention.counts", { workspaceId: org.a, ...narrow });
      expect(c.approvals).toEqual(await run(org.owner, "approvals.counts", { workspaceId: org.a, ...narrow }));
      expect(c.approvals.total).toBe(expected);
      expect(c.failed.post).toBe(expected); // the failed post is at location two
    }
    const q = await run<Queue>(org.owner, "attention.queue", { workspaceId: org.a, locationIds: [one.row.id] });
    expect(q.items.some((i) => i.kind === "approval")).toBe(false);
    expect(q.counts.total).toBe(q.counts.approvals.total + q.counts.reviews.total + q.counts.changes + q.counts.proposals + q.counts.failed.total);
  });

  it("the owner layout's location cards narrow too", async () => {
    const { org, one, two } = await fixture();
    expect((await run<Queue>(org.owner, "attention.queue", { workspaceId: org.a })).locations.map((l) => l.id).sort()).toEqual([one.row.id, two.row.id].sort());
    expect((await run<Queue>(org.owner, "attention.queue", { workspaceId: org.a, locationIds: [one.row.id] })).locations.map((l) => l.id)).toEqual([one.row.id]);
  });

  it("another organization's location id counts nothing", async () => {
    const mine = await fixture();
    const theirs = await fixture();
    const c = await run<Counts>(mine.org.owner, "attention.counts", { locationIds: [theirs.one.row.id] });
    expect(c.reviews.total).toBe(0);
    expect(c.changes).toBe(0);
    expect(c.failed.reply).toBe(0);
  });
});
