import { afterAll, describe, expect, it } from "vitest";
import { createDb, locations, memberships, notifications, organizations, reviewReplies, reviews, users, workspaces, googleNotifications } from "@opengmb/db";
import { runDigest, type EmailMessage } from "./digest";
import { renderOwnerDigest } from "./owner-digest";

const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
afterAll(() => sql.end());
const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const NOW = new Date("2026-12-07T13:00:00.000Z");
const APP = "https://app.example.test";
const SECRET = "Dr Smith ignored my diabetes and my husband Robert Jones was rude";

async function world(o: { kind?: "own_business" | "agency" | null; category?: string; role?: "owner" | "client_approver" } = {}) {
  const [org] = await db.insert(organizations).values({ name: `org-${uniq()}`, accountKind: o.kind === undefined ? "own_business" : o.kind }).returning();
  const [ws] = await db.insert(workspaces).values({ orgId: org!.id, name: `ws-${uniq()}` }).returning();
  const [loc] = await db
    .insert(locations)
    .values({ orgId: org!.id, workspaceId: ws!.id, name: "Maple Bakery", primaryCategory: o.category ?? "categories/gcid:bakery" })
    .returning();
  const userId = `u-${uniq()}`;
  await db.insert(users).values({ id: userId, name: "T", email: `${userId}@example.test` });
  const role = o.role ?? "owner";
  await db.insert(memberships).values({ orgId: org!.id, userId, role, workspaceId: role === "owner" ? null : ws!.id });
  let n = 0;
  /** A review at the same location that nobody was notified about (it must not appear in the email). */
  const quiet = async (rating: number) => {
    const at = new Date(NOW.getTime() - 3600_000);
    const [r] = await db.insert(reviews).values({ orgId: org!.id, workspaceId: ws!.id, locationId: loc!.id, googleReviewName: `accounts/9/locations/9/reviews/${uniq()}`, reviewerDisplayName: "Quiet Quentin", starRating: rating, comment: SECRET, createTime: at, updateTime: at }).returning();
    return r!.id;
  };
  /** A review and its unread notification. `negative` mirrors the worker: a low-star review raises review.negative, a new one google.new_review. */
  const review = async (rating: number, opts: { draft?: boolean; noReply?: boolean; replied?: boolean; name?: string } = {}) => {
    n++;
    const at = new Date(NOW.getTime() - 3600_000 * (2 + n));
    const gname = `accounts/108${Date.now()}/locations/${n}${Date.now() % 1e9}/reviews/ChdDSUhNMG9nS0VJQ0FnSUR${uniq().replace(/-/g, "")}`;
    const [r] = await db
      .insert(reviews)
      .values({
        orgId: org!.id, workspaceId: ws!.id, locationId: loc!.id, googleReviewName: gname,
        reviewerDisplayName: opts.name ?? `Reviewer ${n}`, starRating: rating, comment: SECRET, createTime: at, updateTime: at,
        replyComment: opts.replied ? "Thanks" : null, replyUpdateTime: opts.replied ? at : null,
        noReplyAt: opts.noReply ? at : null, noReplyBy: opts.noReply ? userId : null,
      })
      .returning();
    if (opts.draft) await db.insert(reviewReplies).values({ orgId: org!.id, workspaceId: ws!.id, reviewId: r!.id, revision: 1, body: "Thank you!", status: "draft", createdBy: userId, createdSurface: "ui" });
    if (rating <= 3) {
      await db.insert(notifications).values({ orgId: org!.id, userId, kind: "review.negative", title: "Negative review at Maple Bakery", link: `/reviews?review=${r!.id}`, sourceType: "review", sourceId: `${r!.id}:${at.toISOString()}`, createdAt: at });
    } else {
      const [g] = await db.insert(googleNotifications).values({ orgId: org!.id, locationId: loc!.id, pubsubMessageId: `m-${uniq()}`, type: "NEW_REVIEW", resourceName: gname, locationName: "locations/1", payload: {} }).returning();
      await db.insert(notifications).values({ orgId: org!.id, userId, kind: "google.new_review", title: "New review at Maple Bakery", link: null, sourceType: "google_notification", sourceId: g!.id, createdAt: at });
    }
    return r!.id;
  };
  return { org: org!.id, userId, locId: loc!.id, review, quiet };
}

async function digest(w: { org: string; userId: string }) {
  const sent: EmailMessage[] = [];
  await runDigest(db, { sendEmail: async (m) => void sent.push(m), apiKey: "re_test", from: "OpenGMB <n@example.test>", appUrl: APP, now: () => NOW, orgIds: [w.org] });
  return sent.filter((m) => m.to === `${w.userId}@example.test`);
}

describe("owner morning digest (OM8)", () => {
  it("one link per review, the subject says replies ready only when a draft exists", async () => {
    const w = await world();
    const low = await w.review(1, { name: "Pat Lee" });
    const high = await w.review(5, { name: "Sam Roe" });
    const [m] = await digest(w);
    expect(m!.subject).toBe("OpenGMB: 2 new reviews");
    expect(m!.subject).not.toMatch(/ready/);
    expect(m!.text).toContain("1 star from Pat Lee at Maple Bakery");
    expect(m!.text).toContain(`${APP}/?review=${low}&focus=reply`);
    expect(m!.text).toContain(`${APP}/?review=${high}&focus=reply`);
    expect(m!.html).not.toContain("diabetes");
    expect(m!.text).not.toContain("diabetes");
  });

  it("only the reviews the person was notified about are in the email, matched by Google's name at that location", async () => {
    const w = await world();
    const notified = await w.review(5, { name: "Nora Notified" });
    await w.quiet(5);
    const [m] = await digest(w);
    expect(m!.subject).toBe("OpenGMB: 1 new review");
    expect(m!.text).toContain(notified);
    expect(m!.text).not.toContain("Quentin");
  });

  it("a draft makes the subject say how many replies are ready", async () => {
    const w = await world();
    await w.review(2, { draft: true });
    await w.review(5);
    const [m] = await digest(w);
    expect(m!.subject).toBe("OpenGMB: 2 new reviews, 1 reply ready");
  });

  it("a review marked no reply needed, or already answered, is not counted", async () => {
    const w = await world();
    await w.review(2, { noReply: true });
    await w.review(4, { replied: true });
    const keep = await w.review(1);
    const [m] = await digest(w);
    expect(m!.subject).toBe("OpenGMB: 1 new review");
    expect(m!.text).toContain(keep);
  });

  it("only reviews the feed shows link to Home; the rest link to Reviews with the review selected", async () => {
    const w = await world();
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await w.review(5)); // the 6th is the oldest: beyond the 5 cards
    const [m] = await digest(w);
    const onFeed = ids.slice(0, 5);
    for (const id of onFeed) expect(m!.text).toContain(`${APP}/?review=${id}&focus=reply`);
    expect(m!.text).toContain(`${APP}/reviews?review=${ids[5]}&focus=reply`);
    expect(m!.text).not.toContain(`${APP}/?review=${ids[5]}`);
  });

  it("a restricted (healthcare) location: no reviewer name, no stars, no text; a count and one link", async () => {
    const w = await world({ category: "categories/gcid:dentist" });
    await w.review(1, { name: "Robert Jones" });
    await w.review(5, { name: "Dana Fox" });
    const [m] = await digest(w);
    for (const s of [m!.subject, m!.text, m!.html]) {
      expect(s).not.toContain("Robert");
      expect(s).not.toContain("Dana");
      expect(s).not.toContain("diabetes");
    }
    expect(m!.text).not.toMatch(/\d stars?/);
    expect(m!.text).toContain("2 reviews at Maple Bakery");
    expect(m!.text).toContain(`${APP}/reviews?replied=no`);
    expect(m!.text).not.toContain("focus=reply");
  });

  it("nothing waiting for a reply: the usual digest, unchanged", async () => {
    const w = await world();
    await w.review(5, { replied: true });
    const [m] = await digest(w);
    expect(m!.subject).toBe("OpenGMB: 1 new notification");
  });

  it("an agency account (or an agency's client) keeps the usual digest", async () => {
    const a = await world({ kind: "agency" });
    await a.review(1);
    expect((await digest(a))[0]!.subject).toBe("OpenGMB: 1 new notification");
    const c = await world({ role: "client_approver" });
    await c.review(1);
    expect((await digest(c))[0]!.subject).toMatch(/: 1 new notification$/); // the agency's own wording, not the owner email
  });

  it("an account that never answered the question is owner mode with up to 3 active locations, as Home", async () => {
    const w = await world({ kind: null });
    await w.review(3);
    expect((await digest(w))[0]!.subject).toBe("OpenGMB: 1 new review");
  });

  it("renders no em dash and escapes names", () => {
    const r = renderOwnerDigest(
      [{ id: "r1", rating: 1, reviewer: "A <b>x</b>", locationName: "L", restricted: false, onFeed: true, draft: true }],
      [{ label: "Profile changes", n: 2 }],
      APP,
    );
    for (const s of [r.subject, r.text, r.html]) expect(s).not.toContain("—");
    expect(r.html).not.toContain("<b>x</b>");
    expect(r.text).toContain("Profile changes: 2");
  });
});
