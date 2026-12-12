// FX16: reviews Google no longer has. The review sync only marks a stored review gone when a COMPLETE list no longer shows it AND
// reviews.get answers 404 for it (Google documents get -> NOT_FOUND for a deleted review, but not that list omits it, and says pages
// after the first can miss reviews). Nothing is deleted; the row stays for history and leaves queues and counts.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { auditLog, createDb, locations, reviewReplies, reviews } from "@opengmb/db";
import { REVIEWS_CONFIG } from "./config/reviews";
import { GoogleApiError } from "./google/errors";
import { MockGoogleClient } from "./google/mock-client";
import { ensureQueues } from "./jobs";
import { processReviewSync, REVIEW_SYNC_QUEUE } from "./reviews/sync";
import { confirmMissingReviews, isUnderLocation, markReviewGone } from "./reviews/gone";
import { makeKit, uniq } from "./testkit";
import { countPendingTopics } from "./reviews/topics";
import { reviewStats } from "./reviews/stats";
import { locationStats } from "./locations/stats";

const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql: client } = createDb(url);
const mock = new MockGoogleClient();
const kit = makeKit(db, mock);
let org: Awaited<ReturnType<typeof kit.makeOrg>>;

beforeAll(async () => {
  await ensureQueues(url!, [REVIEW_SYNC_QUEUE]);
  org = await kit.makeOrg();
});
afterAll(async () => {
  await kit.deactivateAll();
  await client.end();
});

/** A Google that can hide reviews from list (`hidden`), answer 404 for get (`deleted`), or fail get (`broken`), and counts get calls. */
function fake() {
  const hidden = new Set<string>();
  const deleted = new Set<string>();
  const broken = new Set<string>();
  const gets: string[] = [];
  const g = Object.assign(Object.create(mock) as MockGoogleClient, {
    listReviews: async (a: string, l: string, o?: { pageToken?: string; pageSize?: number }) => {
      const r = await mock.listReviews(a, l, o);
      return { ...r, reviews: r.reviews.filter((x) => !hidden.has(x.name)) };
    },
    getReview: async (name: string) => {
      gets.push(name);
      if (deleted.has(name)) throw new GoogleApiError(404, { error: { status: "NOT_FOUND" } }, "Google API error 404");
      if (broken.has(name)) throw new GoogleApiError(500, {});
      return mock.getReview(name);
    },
  });
  return { g, hidden, deleted, broken, gets };
}

async function location(n: number) {
  const loc = await org.mkLoc(org.a);
  const names = Array.from({ length: n }, (_, i) =>
    mock.addReview(loc.row.googleAccountName!, loc.row.googleLocationId!, { comment: `Review ${i}`, createTime: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() }),
  );
  return { loc, names };
}
async function sync(loc: Awaited<ReturnType<typeof location>>["loc"], g: MockGoogleClient) {
  const out = (await kit.run(org.owner, "reviews.sync", { workspaceId: org.a, locationIds: [loc.row.id] })) as { syncs: { syncId: string }[] };
  return processReviewSync(db, out.syncs[0]!.syncId, { client: g });
}
const rowOf = async (name: string) => (await db.select().from(reviews).where(eq(reviews.googleReviewName, name)))[0]!;
const audits = (action: string, entityId: string) =>
  db.select().from(auditLog).where(and(eq(auditLog.orgId, org.orgId), eq(auditLog.action, action), eq(auditLog.entityId, entityId)));
const listed = async (locId: string) =>
  ((await kit.run(org.owner, "reviews.list", { locationIds: [locId], limit: 100 })) as { items: { googleReviewName: string }[] }).items.map((i) => i.googleReviewName);

describe("review sync marks reviews Google no longer has (FX16)", () => {
  it("a complete list that omits a review Google also answers 404 for marks it gone: row kept, audited, hidden from the list", async () => {
    const { loc, names } = await location(3);
    const f = fake();
    await sync(loc, f.g); // all three stored
    expect(await listed(loc.row.id)).toHaveLength(3); // denominator
    f.hidden.add(names[0]!);
    f.deleted.add(names[0]!);
    const counts = await sync(loc, f.g);
    expect(counts).toMatchObject({ fetched: 2, truncated: false });
    const gone = await rowOf(names[0]!);
    expect(gone.goneAt).not.toBeNull(); // the row is still there
    expect((await rowOf(names[1]!)).goneAt).toBeNull();
    expect(await listed(loc.row.id)).toEqual(expect.not.arrayContaining([names[0]!]));
    expect(await listed(loc.row.id)).toHaveLength(2);
    const [a] = await audits("review.gone", gone.id);
    expect(a!.after).toMatchObject({ gone: true, source: "review_sync" });
    // The review is still readable by id (history), just not listed.
    const got = (await kit.run(org.owner, "reviews.get", { id: gone.id })) as { review: { id: string } };
    expect(got.review.id).toBe(gone.id);
  });

  it("a review the list omits but Google still returns from get is NOT marked gone (list can miss reviews)", async () => {
    const { loc, names } = await location(2);
    const f = fake();
    await sync(loc, f.g);
    f.hidden.add(names[1]!);
    await sync(loc, f.g);
    expect((await rowOf(names[1]!)).goneAt).toBeNull();
    expect(f.gets).toContain(names[1]!); // it was checked, and Google had it
  });

  it("an error from get (not a 404) leaves the review alone", async () => {
    const { loc, names } = await location(2);
    const f = fake();
    await sync(loc, f.g);
    f.hidden.add(names[0]!);
    f.broken.add(names[0]!);
    await sync(loc, f.g);
    expect((await rowOf(names[0]!)).goneAt).toBeNull();
    expect((await rowOf(names[0]!)).goneCheckedAt).toBeNull(); // an error is not a check: it is asked again next time
  });

  it("an empty list never marks anything (no get calls)", async () => {
    const { loc, names } = await location(2);
    const f = fake();
    await sync(loc, f.g);
    for (const n of names) {
      f.hidden.add(n);
      f.deleted.add(n);
    }
    const getsBefore = f.gets.length;
    await sync(loc, f.g);
    expect(f.gets.length).toBe(getsBefore);
    for (const n of names) expect((await rowOf(n)).goneAt).toBeNull();
  });

  it("a list cut short by the page cap never marks anything", async () => {
    const { loc, names } = await location(2);
    const f = fake();
    await sync(loc, f.g);
    f.hidden.add(names[0]!);
    f.deleted.add(names[0]!);
    const endless = Object.assign(Object.create(f.g) as MockGoogleClient, {
      listReviews: async (a: string, l: string, o?: { pageToken?: string; pageSize?: number }) => ({ ...(await f.g.listReviews(a, l, o)), nextPageToken: "more" }),
    });
    const getsBefore = f.gets.length;
    expect(await sync(loc, endless)).toMatchObject({ truncated: true });
    expect(f.gets.length).toBe(getsBefore);
    expect((await rowOf(names[0]!)).goneAt).toBeNull();
  });

  it("a failed list (Google error) marks nothing and checks nothing", async () => {
    const { loc, names } = await location(2);
    const f = fake();
    await sync(loc, f.g);
    f.deleted.add(names[0]!);
    const failing = Object.assign(Object.create(f.g) as MockGoogleClient, {
      listReviews: async () => {
        throw new GoogleApiError(500, {});
      },
    });
    const getsBefore = f.gets.length;
    await expect(sync(loc, failing)).rejects.toThrow();
    expect(f.gets.length).toBe(getsBefore);
    expect((await rowOf(names[0]!)).goneAt).toBeNull();
  });

  it("at most goneRecheckPerSync reviews are re-checked per sync; the rest wait for the next one", async () => {
    const cap = REVIEWS_CONFIG.goneRecheckPerSync;
    const { loc, names } = await location(cap + 3);
    const f = fake();
    await sync(loc, f.g);
    // keep one review listed so the list is not empty
    const vanished = names.slice(1);
    for (const n of vanished) {
      f.hidden.add(n);
      f.deleted.add(n);
    }
    const getsBefore = f.gets.length;
    await sync(loc, f.g);
    expect(f.gets.length - getsBefore).toBe(cap);
    const goneNow = (await Promise.all(vanished.map(rowOf))).filter((r) => r.goneAt).length;
    expect(goneNow).toBe(cap);
    await sync(loc, f.g);
    expect((await Promise.all(vanished.map(rowOf))).filter((r) => r.goneAt)).toHaveLength(vanished.length);
    expect((await rowOf(names[0]!)).goneAt).toBeNull();
  });

  it("a gone review that Google lists again comes back, audited", async () => {
    const { loc, names } = await location(2);
    const f = fake();
    await sync(loc, f.g);
    f.hidden.add(names[0]!);
    f.deleted.add(names[0]!);
    await sync(loc, f.g);
    expect((await rowOf(names[0]!)).goneAt).not.toBeNull();
    f.hidden.delete(names[0]!);
    f.deleted.delete(names[0]!);
    await sync(loc, f.g);
    const row = await rowOf(names[0]!);
    expect(row.goneAt).toBeNull();
    expect((await audits("review.gone_cleared", row.id))).toHaveLength(1);
    expect(await listed(loc.row.id)).toContain(names[0]!);
  });

  it("a gone review leaves the needs-reply counts", async () => {
    const { loc, names } = await location(3);
    const f = fake();
    await sync(loc, f.g);
    type Counts = { reviews: { total: number } };
    const before = (await kit.run(org.owner, "attention.counts", { workspaceId: org.a, locationIds: [loc.row.id] })) as Counts;
    expect(before.reviews.total).toBe(3);
    f.hidden.add(names[2]!);
    f.deleted.add(names[2]!);
    await sync(loc, f.g);
    const after = (await kit.run(org.owner, "attention.counts", { workspaceId: org.a, locationIds: [loc.row.id] })) as Counts;
    expect(after.reviews.total).toBe(2);
  });

  it("a location moved to another Google account: reviews made under the old account are never suspects", async () => {
    const { loc, names } = await location(2);
    const f = fake();
    await sync(loc, f.g);
    // The location is relinked: new account, same location id. Its list now shows one review under the new account only.
    const newAccount = "accounts/200000000000000000009";
    await db.update(locations).set({ googleAccountName: newAccount }).where(eq(locations.id, loc.row.id));
    mock.addReview(newAccount, loc.row.googleLocationId!, { comment: "Under the new account" });
    for (const n of names) f.deleted.add(n); // Google would 404 these names: that proves nothing about the new account
    const getsBefore = f.gets.length;
    const out = (await kit.run(org.owner, "reviews.sync", { workspaceId: org.a, locationIds: [loc.row.id] })) as { syncs: { syncId: string }[] };
    await processReviewSync(db, out.syncs[0]!.syncId, { client: f.g });
    expect(f.gets.length).toBe(getsBefore);
    for (const n of names) expect((await rowOf(n)).goneAt).toBeNull();
    expect(isUnderLocation({ googleAccountName: newAccount, googleLocationId: loc.row.googleLocationId }, names[0]!)).toBe(false);
  });

  it("a suspect is not asked again for goneRecheckDays, so the same suspects cannot use the cap every sync", async () => {
    const cap = REVIEWS_CONFIG.goneRecheckPerSync;
    const { loc, names } = await location(cap + 3);
    const f = fake();
    await sync(loc, f.g);
    const vanished = names.slice(1); // cap + 2 suspects; none is actually gone (get answers)
    for (const n of vanished) f.hidden.add(n);
    const listedNames = [names[0]!];
    const t0 = new Date("2026-12-06T00:00:00Z");
    const locRow = { id: loc.row.id, googleAccountName: loc.row.googleAccountName, googleLocationId: loc.row.googleLocationId };
    const before = f.gets.length;
    const first = await confirmMissingReviews(db, f.g, locRow, listedNames, { now: t0 });
    expect(first.suspects).toBe(cap + 2);
    expect(f.gets.length - before).toBe(cap);
    const second = await confirmMissingReviews(db, f.g, locRow, listedNames, { now: new Date(t0.getTime() + 3600_000) });
    expect(second.suspects).toBe(2); // the ten just asked are skipped, the two never asked come next
    expect(f.gets.length - before).toBe(cap + 2);
    const third = await confirmMissingReviews(db, f.g, locRow, listedNames, { now: new Date(t0.getTime() + 2 * 3600_000) });
    expect(third.suspects).toBe(0);
    const later = await confirmMissingReviews(db, f.g, locRow, listedNames, { now: new Date(t0.getTime() + (REVIEWS_CONFIG.goneRecheckDays + 1) * 86_400_000) });
    expect(later.suspects).toBe(cap + 2); // asked again after the window
  });

  it("marking a review gone closes EVERY open revision (draft, pending approval, approved, blocked, failed), each audited, and does so again for a review already marked", async () => {
    const statuses = ["draft", "pending_approval", "approved", "blocked", "failed"] as const;
    const { loc, names } = await location(statuses.length);
    const f = fake();
    await sync(loc, f.g);
    for (const [i, st] of statuses.entries()) {
      const rev = await rowOf(names[i]!);
      const [reply] = await db
        .insert(reviewReplies)
        .values({ orgId: org.orgId, workspaceId: org.a, reviewId: rev.id, revision: 1, status: st, body: "Thank you.", createdBy: org.ownerId, createdSurface: "ui", publishRequestedAt: st === "approved" ? new Date() : null })
        .returning();
      const out = await db.transaction((tx) => markReviewGone(tx, rev.id, "review_sync"));
      expect(out).toEqual({ newlyMarked: true, closed: 1 });
      expect((await db.select().from(reviewReplies).where(eq(reviewReplies.id, reply!.id)))[0]).toMatchObject({ status: "review_gone", publishRequestedAt: null });
      expect((await audits("review_reply.review_gone", reply!.id))[0]!.after).toMatchObject({ status: "review_gone" });
    }
    // Already marked, but a revision was opened since (older data): it is still closed.
    const rev = await rowOf(names[0]!);
    const [late] = await db
      .insert(reviewReplies)
      .values({ orgId: org.orgId, workspaceId: org.a, reviewId: rev.id, revision: 2, status: "draft", body: "Late.", createdBy: org.ownerId, createdSurface: "ui" })
      .returning();
    expect(await db.transaction((tx) => markReviewGone(tx, rev.id, "review_sync"))).toEqual({ newlyMarked: false, closed: 1 });
    expect((await db.select().from(reviewReplies).where(eq(reviewReplies.id, late!.id)))[0]!.status).toBe("review_gone");
    expect(await audits("review.gone", rev.id)).toHaveLength(1); // audited once
  });

  it("a gone review leaves rating stats, location stats and search (Google no longer shows it)", async () => {
    const { loc, names } = await location(3);
    const f = fake();
    await sync(loc, f.g);
    const day = (d: Date) => d.toISOString().slice(0, 10);
    const range = { from: "2025-12-01", to: day(new Date(Date.now() + 86_400_000)) } as Parameters<typeof reviewStats>[1]["range"];
    const stats = () => reviewStats(db, { locations: [{ id: loc.row.id, label: "L" }], range });
    const search = async () =>
      ((await kit.run(org.owner, "search.everything", { q: "Review", locationIds: [loc.row.id] })) as { reviews: unknown[] }).reviews.length;
    expect((await stats()).newReviews).toBe(3); // denominators first
    expect((await locationStats(db, org.orgId, [loc.row.id]))[0]!.reviews.total).toBe(3);
    expect(await search()).toBe(3);
    f.hidden.add(names[2]!);
    f.deleted.add(names[2]!);
    await sync(loc, f.g);
    expect((await stats()).newReviews).toBe(2);
    expect((await locationStats(db, org.orgId, [loc.row.id]))[0]!.reviews.total).toBe(2);
    expect(await search()).toBe(2);
  });

  // Direct rows: the surfaces below only read the table.
  async function insertReview(locId: string, o: { rating: number; comment: string; goneAt?: Date; createdAgoDays?: number }) {
    const at = new Date(Date.now() - (o.createdAgoDays ?? 1) * 86_400_000);
    const [r] = await db
      .insert(reviews)
      .values({ orgId: org.orgId, workspaceId: org.a, locationId: locId, googleReviewName: `accounts/1/locations/2/reviews/${uniq()}`, reviewerDisplayName: "Pat", starRating: o.rating, comment: o.comment, createTime: at, updateTime: at, goneAt: o.goneAt ?? null })
      .returning();
    return r!;
  }

  it("a gone review leaves the healthcheck (a recent unreplied review fails the check until it is gone), the review link summary and the competitor benchmark", async () => {
    const loc = await org.mkLoc(org.a);
    const live = await insertReview(loc.row.id, { rating: 5, comment: "Live" });
    const gone = await insertReview(loc.row.id, { rating: 1, comment: "Gone" });
    type H = { checks: { id: string; status: string }[] };
    const unreplied = async () => ((await kit.run(org.owner, "locations.healthcheck", { locationId: loc.row.id })) as H).checks.find((c) => c.id === "unreplied_reviews")!.status;
    const linkCount = async () => ((await kit.run(org.owner, "reviewLinks.get", { locationId: loc.row.id })) as { summary: { count: number; avgRating: number | null } }).summary;
    const own = async () => ((await kit.run(org.owner, "reviews.competitorBenchmark", { locationId: loc.row.id })) as { own: { reviewCount: number; rating: number | null } }).own;
    expect(await unreplied()).toBe("fail");
    expect(await linkCount()).toMatchObject({ count: 2, avgRating: 3 });
    expect(await own()).toMatchObject({ reviewCount: 2, rating: 3 });
    await db.update(reviews).set({ goneAt: new Date() }).where(eq(reviews.id, gone.id));
    await db.update(reviews).set({ replyComment: "Thanks", replyUpdateTime: new Date() }).where(eq(reviews.id, live.id));
    expect(await unreplied()).toBe("pass"); // the only unreplied one is gone
    expect(await linkCount()).toMatchObject({ count: 1, avgRating: 5 });
    expect(await own()).toMatchObject({ reviewCount: 1, rating: 5 });
  });

  it("no AI is spent on a gone review: topic classification skips it", async () => {
    const loc = await org.mkLoc(org.a);
    const a = await insertReview(loc.row.id, { rating: 5, comment: "Topic text one" });
    const b = await insertReview(loc.row.id, { rating: 5, comment: "Topic text two", goneAt: new Date() });
    const params = { orgId: org.orgId, workspaceId: org.a, locationIds: [loc.row.id] } as Parameters<typeof countPendingTopics>[1];
    expect(await countPendingTopics(db, params)).toBe(1);
    expect(a.id).not.toBe(b.id);
  });

  it("the export with replied=false or replied=true never returns a gone review, but with no replied filter it keeps it with Needs reply = no", async () => {
    const loc = await org.mkLoc(org.a);
    await insertReview(loc.row.id, { rating: 5, comment: "Exp live" });
    await insertReview(loc.row.id, { rating: 2, comment: "Exp gone", goneAt: new Date() });
    const rows = async (input: Record<string, unknown>) =>
      (((await kit.run(org.owner, "reviews.export", { locationIds: [loc.row.id], ...input })) as { csv: string }).csv.match(/Exp (live|gone)/g) ?? []).sort();
    expect(await rows({})).toEqual(["Exp gone", "Exp live"]);
    expect(await rows({ replied: false })).toEqual(["Exp live"]);
    expect(await rows({ replied: true })).toEqual([]);
  });
});
