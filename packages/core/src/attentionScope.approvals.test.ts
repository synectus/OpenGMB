import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { createDb, profileChangeSets, reviewReplies, reviews, posts } from "@opengmb/db";
import type { Actor } from "./actor";
import { setEmailSender } from "./email";
import { setSharedMockGoogleClient } from "./google/factory";
import { MockGoogleClient } from "./google/mock-client";
import { ThrottledGoogleClient } from "./google/throttled-client";
import { POST_EDIT_QUEUE } from "./posts/edit";
import { POST_SEND_QUEUE, processPostSend } from "./posts/jobs";
import { makeKit, uniq, type Loc, type Org } from "./testkit";

// FX10 (second review): every approval kind, failed change sets and waiting-to-publish narrow to a location or group,
// with non-zero numbers on both sides so a count that ignored the narrowing would fail.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
const boss = new PgBoss(url);
const mock = new MockGoogleClient();
const kit = makeKit(db, mock);
const { run } = kit;
const tok = () => Math.random().toString(36).slice(2, 10).replace(/\d/g, "q");
let seq = 0;

beforeAll(async () => {
  process.env.GOOGLE_BUSINESS_API_MODE = "mock";
  setSharedMockGoogleClient(mock);
  setEmailSender(async () => {}, true);
  await boss.start();
  await boss.createQueue(POST_SEND_QUEUE);
  await boss.createQueue(POST_EDIT_QUEUE);
});
afterAll(async () => {
  await kit.deactivateAll();
  setEmailSender(null);
  setSharedMockGoogleClient(null);
  await boss.stop();
  await sql.end();
});

type Counts = {
  approvals: { reply: number; post: number; changeset: number; postedit: number; total: number };
  failed: { reply: number; post: number; changeset: number; total: number };
  waitingToPublish: number;
};

async function pendingPost(actor: Actor, workspaceId: string, loc: Loc) {
  const { post } = await run<{ post: { id: string } }>(actor, "posts.createDraft", { workspaceId, locationIds: [loc.row.id], topicType: "STANDARD", summary: `Book online this week ${tok()}.` });
  await run(actor, "posts.submit", { id: post.id, acknowledgeWarnings: true });
  return post.id;
}
async function proposeSet(actor: Actor, workspaceId: string, loc: Loc) {
  const fields = { title: `Clinic ${tok()}` };
  const p = await run<{ locations: { locationId: string; current: unknown }[] }>(actor, "profile.preview", { locationIds: [loc.row.id], fields });
  const out = await run<{ changeSet: { id: string } }>(actor, "profile.propose", { workspaceId, locationIds: [loc.row.id], fields, snapshots: p.locations.map((l) => ({ locationId: l.locationId, current: l.current })) });
  return out.changeSet.id;
}
async function pendingEdit(actor: Actor, approver: Actor, workspaceId: string, loc: Loc) {
  const { post } = await run<{ post: { id: string } }>(actor, "posts.createDraft", { workspaceId, locationIds: [loc.row.id], topicType: "STANDARD", summary: `Spring checkup week ${tok()}.` });
  await run(actor, "posts.submit", { id: post.id, acknowledgeWarnings: true });
  await run(approver, "posts.approve", { id: post.id });
  await processPostSend(db, { postId: post.id, occurrence: 0 }, { client: new ThrottledGoogleClient(mock, db) });
  await run(actor, "posts.proposeEdit", { id: post.id, summary: `New spring hours ${tok()}.`, acknowledgeWarnings: true });
}
async function approvedUnposted(org: Org, loc: Loc) {
  const at = new Date();
  const [r] = await db.insert(reviews).values({ orgId: org.orgId, workspaceId: loc.row.workspaceId, locationId: loc.row.id, googleReviewName: `${loc.parent}/reviews/${uniq()}-${seq++}`, starRating: 2, comment: "Slow.", createTime: at, updateTime: at }).returning();
  await db.insert(reviewReplies).values({ orgId: org.orgId, workspaceId: r!.workspaceId, reviewId: r!.id, revision: 1, body: "Sorry about that.", status: "approved", createdBy: org.ownerId, createdSurface: "ui", submittedAt: at, approvedAt: at, approvedBy: org.ownerId });
}

/** At each of two locations: a pending post, change set and post edit, a failed post and change set, and an approved reply nobody posted. */
async function fixture() {
  const org = await kit.makeOrg();
  const one = await org.mkLoc(org.a);
  const two = await org.mkLoc(org.a);
  for (const loc of [one, two]) {
    await pendingPost(org.manager, org.a, loc);
    await proposeSet(org.manager, org.a, loc);
    await pendingEdit(org.manager, org.approverA, org.a, loc);
    const failedPost = await pendingPost(org.manager, org.a, loc);
    await db.update(posts).set({ status: "failed" }).where(eq(posts.id, failedPost));
    const failedSet = await proposeSet(org.manager, org.a, loc);
    await db.update(profileChangeSets).set({ status: "failed" }).where(eq(profileChangeSets.id, failedSet));
    await approvedUnposted(org, loc);
  }
  const g = (await run(org.manager, "locationGroups.create", { workspaceId: org.a, name: `Group ${uniq()}` })) as { group: { id: string } };
  await run(org.manager, "locationGroups.setMembers", { groupId: g.group.id, locationIds: [one.row.id] });
  return { org, one, two, groupId: g.group.id };
}

describe("every approval kind, failed change sets and waiting-to-publish narrow (FX10)", () => {
  it("a location or group sees only its own, with the same numbers as the approval and not-posted pages", async () => {
    const { org, one, groupId } = await fixture();
    const base = { workspaceId: org.a };
    const whole = await run<Counts>(org.owner, "attention.counts", base);
    // canaries: client-wide numbers are the sum of both locations, so a narrowing that did nothing would fail below
    expect(whole.approvals).toMatchObject({ post: 2, changeset: 2, postedit: 2 });
    expect(whole.failed).toMatchObject({ post: 2, changeset: 2 });
    expect(whole.waitingToPublish).toBe(2);
    for (const narrow of [{ locationIds: [one.row.id] }, { groupId }]) {
      const c = await run<Counts>(org.owner, "attention.counts", { ...base, ...narrow });
      expect(c.approvals).toMatchObject({ post: 1, changeset: 1, postedit: 1 });
      expect(c.approvals).toEqual(await run(org.owner, "approvals.counts", { ...base, ...narrow }));
      expect(c.failed).toMatchObject({ post: 1, changeset: 1 });
      expect(c.waitingToPublish).toBe(1);
      // The "N waiting to publish" banner links to /approvals/not-posted, which asks reviewReplies.listQueue with this narrowing.
      const page = await run<{ items: { reply: { publishPending: boolean } }[] }>(org.owner, "reviewReplies.listQueue", { status: "approved", workspaceId: org.a, ...narrow });
      expect(page.items.filter((i) => !i.reply.publishPending)).toHaveLength(c.waitingToPublish);
    }
  });

  it("another organization's group, approvals, failed posts and waiting replies count nothing", async () => {
    const mine = await fixture();
    const theirs = await fixture();
    for (const narrow of [{ groupId: theirs.groupId }, { locationIds: [theirs.one.row.id] }]) {
      const c = await run<Counts>(mine.org.owner, "attention.counts", narrow);
      expect(c.approvals.total).toBe(0);
      expect(c.failed.total).toBe(0);
      expect(c.waitingToPublish).toBe(0);
      const q = await run<{ items: unknown[] }>(mine.org.owner, "attention.queue", narrow);
      expect(q.items).toEqual([]);
      const page = await run<{ items: unknown[] }>(mine.org.owner, "reviewReplies.listQueue", { status: "approved", ...narrow });
      expect(page.items).toEqual([]);
    }
  });

  it("a caller limited to one workspace gets nothing for a location or group of another workspace in the same organization", async () => {
    const org = await kit.makeOrg();
    const locB = await org.mkLoc(org.b);
    await approvedUnposted(org, locB);
    const g = (await run(org.manager, "locationGroups.create", { workspaceId: org.b, name: `Group ${uniq()}` })) as { group: { id: string } };
    await run(org.manager, "locationGroups.setMembers", { groupId: g.group.id, locationIds: [locB.row.id] });
    for (const narrow of [{ locationIds: [locB.row.id] }, { groupId: g.group.id }]) {
      const seen = await run<{ items: unknown[] }>(org.owner, "reviewReplies.listQueue", { status: "approved", ...narrow });
      expect(seen.items).toHaveLength(1); // canary: the owner sees it, so an empty result below is the workspace limit
      const limited = await run<{ items: unknown[] }>(org.approverA, "reviewReplies.listQueue", { status: "approved", ...narrow });
      expect(limited.items).toEqual([]);
      const counts = await run<{ approvals: { total: number }; waitingToPublish: number }>(org.approverA, "attention.counts", narrow);
      expect(counts.waitingToPublish).toBe(0);
    }
  });
});
