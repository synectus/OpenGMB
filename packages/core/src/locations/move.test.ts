// FX13b: a location moves to the account whose connected Google account lists it, whatever state the other copy is in.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql as dsql } from "drizzle-orm";
import {
  auditLog, createDb, googleConnections, locationImports, locations, memberships, notifications, organizations,
  postTargets, posts, reviewReplies, reviewSyncs, reviews, users,
} from "@opengmb/db";
import type { PgBoss } from "pg-boss";
import { setEmailSender, type EmailMessage } from "../email";
import { loadActor } from "../actor";
import { executeAction } from "../executor";
import { setSharedMockGoogleClient } from "../google/factory";
import { MockGoogleClient } from "../google/mock-client";
import type { GoogleLocation } from "../google/client";
import { processPostSend } from "../posts/jobs";
import { processReplyPublish } from "../reviews/reply-jobs";
import { processReviewSync } from "../reviews/sync";
import { upsertReviewsWithChanges } from "../reviews/upsert";
import { ACCOUNT, claimFixtures, daysAgo, freshLocationName, startQueues, uniq } from "./claim-fixtures";
import { claimStateFor, setGoogleAccessProof } from "./claim";
import { LOCATION_MOVED_EMAIL_QUEUE, locationMovedEmail, processLocationMovedEmail, type LocationMove } from "./moved-email";
import { GoogleTokenRefreshError } from "../google/errors";
import { resetAccessRecheckMemory } from "../google/access-recheck";

vi.mock("../google/factory", async (orig) => {
  const m = await orig<typeof import("../google/factory")>();
  return { ...m, createGoogleClient: vi.fn(m.createGoogleClient) };
});
const factory = await import("../google/factory");

const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql: client } = createDb(url);
const fx = claimFixtures(db);
let boss: PgBoss;
let sent: EmailMessage[] = [];
beforeAll(async () => {
  boss = await startQueues(url);
});
beforeEach(() => {
  sent = [];
  setEmailSender(async (m) => void sent.push(m), true);
  setGoogleAccessProof(true);
});
afterEach(() => {
  setEmailSender(null);
  setSharedMockGoogleClient(null);
});
afterAll(async () => {
  await boss.stop();
  await client.end();
});

const auditOf = (orgId: string, action: string) =>
  db.select().from(auditLog).where(and(eq(auditLog.orgId, orgId), eq(auditLog.action, action)));
const activeRowsFor = (name: string) =>
  db.select().from(locations).where(and(eq(locations.googleLocationId, name), eq(locations.status, "active")));
/** The moved-email jobs queued for one old location, as pg-boss holds them. */
const emailJobsFor = async (locationId: string) =>
  (await client`select data from pgboss.job where name = ${LOCATION_MOVED_EMAIL_QUEUE} and data->>'locationId' = ${locationId}`).map((r) => r.data as LocationMove);
/** Run what the worker would: every queued moved-email job for this location. */
const drainEmails = async (locationId: string) => {
  for (const j of await emailJobsFor(locationId)) await processLocationMovedEmail(db, j);
};
const addOwner = async (orgId: string) => {
  const id = `u-${uniq()}`;
  await db.insert(users).values({ id, name: "Second owner", email: `${id}@example.test`, emailVerified: true });
  await db.insert(memberships).values({ orgId, userId: id, role: "owner" });
  return { id, email: `${id}@example.test` };
};
/** A mock Google that lists exactly the given locations under ACCOUNT and carries their reviews. */
class ListingMock extends MockGoogleClient {
  constructor(private readonly names: string[]) {
    super();
  }
  override async listLocations() {
    return { locations: this.names.map((name) => ({ name, title: `Google ${name}` }) as GoogleLocation) };
  }
}
const syncLocation = async (org: { orgId: string }, locationId: string, mock: MockGoogleClient) => {
  const syncs = await db.select().from(reviewSyncs).where(eq(reviewSyncs.locationId, locationId));
  const pending = syncs.filter((s) => s.status === "pending");
  expect(pending.length).toBeGreaterThan(0);
  for (const s of pending) await processReviewSync(db, s.id, { client: mock });
};
const requestSync = async (org: { orgId: string }, locationId: string) => {
  const [s] = await db.insert(reviewSyncs).values({ orgId: org.orgId, locationId }).returning();
  return s!;
};

describe("FX13b move: a healthy copy elsewhere moves to the account whose Google lists it", () => {
  it("moves it: old row inactive with its history, importer's own fresh row, both audited, old owners emailed once", async () => {
    const old = await fx.makeOrg();
    const second = await addOwner(old.orgId);
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name);
    const res = (await fx.importAs(taker, taker.owner.id, [name])).results[0]!;
    expect(res.result).toBe("taken_over");
    const active = await activeRowsFor(name);
    expect(active.map((r) => r.id)).toEqual([res.locationId]);
    expect(active[0]).toMatchObject({ orgId: taker.orgId, workspaceId: taker.ws, connectionId: taker.connectionId });
    expect(await fx.row(seeded.id)).toMatchObject({ orgId: old.orgId, status: "inactive" });
    expect((await auditOf(old.orgId, "location.released_by_claim"))[0]!.after).toMatchObject({ status: "inactive", reason: "moved_by_google_access" });
    expect((await auditOf(taker.orgId, "location.claimed"))[0]!.after).toMatchObject({ reason: "google_access_elsewhere" });
    const notices = await db.select().from(notifications).where(and(eq(notifications.orgId, old.orgId), eq(notifications.kind, "location.moved")));
    expect(notices[0]!.title).toBe(`Loc ${name} was moved to another OpenGMB account whose Google account manages it. Nothing changed on Google.`);

    // The email is a job queued in the move's transaction; the worker sends one per org-wide owner (not admin, not manager).
    expect(sent).toHaveLength(0);
    expect(await emailJobsFor(seeded.id)).toHaveLength(1);
    await drainEmails(seeded.id);
    expect(sent.map((m) => m.to).sort()).toEqual([old.owner.email, second.email].sort());
    const [takerOrg] = await db.select().from(organizations).where(eq(organizations.id, taker.orgId));
    const blob = JSON.stringify(sent.map((m) => [m.subject, m.html, m.text]));
    expect(blob).toContain(`Loc ${name}`);
    expect(blob).toContain("Nothing changed on Google");
    for (const secret of [taker.orgId, takerOrg!.name, taker.owner.email, taker.admin.email, taker.manager.email, taker.owner.id, res.locationId!]) expect(blob).not.toContain(secret);
    // Importing again changes nothing and queues nothing more; the same job run twice keeps the same idempotency keys.
    expect((await fx.importAs(taker, taker.owner.id, [name])).results[0]!.result).toBe("already_imported");
    expect(await emailJobsFor(seeded.id)).toHaveLength(1);
    const keys = sent.map((m) => m.idempotencyKey);
    await drainEmails(seeded.id);
    expect(sent.slice(2).map((m) => m.idempotencyKey)).toEqual(keys);
    // The importer's request record and audit log carry nothing of the old org.
    const [req] = await db.select().from(locationImports).where(eq(locationImports.orgId, taker.orgId));
    const takerSide = JSON.stringify([req!.results, await auditOf(taker.orgId, "location.claimed"), await auditOf(taker.orgId, "location_import.completed")]);
    for (const secret of [old.orgId, old.owner.email, second.email, seeded.id]) expect(takerSide).not.toContain(secret);
  });

  it("a failing send throws so pg-boss retries (nothing is swallowed); the move itself already committed", async () => {
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name);
    await fx.importAs(taker, taker.owner.id, [name]);
    setEmailSender(async () => { throw new Error("provider down"); }, true);
    await expect(drainEmails(seeded.id)).rejects.toThrow(/failed for 1 of 1 owners/);
    expect(await activeRowsFor(name)).toHaveLength(1);
  });

  it("the old org's scheduled post and queued reply for the location are skipped, not sent, after the move", async () => {
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name);
    const [review] = await db.insert(reviews).values({
      orgId: old.orgId, workspaceId: old.ws, locationId: seeded.id, googleReviewName: `${ACCOUNT}/${name}/reviews/${uniq()}`,
      createTime: new Date(), updateTime: new Date(),
    }).returning();
    const [reply] = await db.insert(reviewReplies).values({
      orgId: old.orgId, workspaceId: old.ws, reviewId: review!.id, revision: 1, body: "Thank you", status: "approved",
      publishRequestedAt: new Date(), createdBy: old.owner.id, createdSurface: "ui",
    }).returning();
    const [post] = await db.insert(posts).values({
      orgId: old.orgId, workspaceId: old.ws, createdBy: old.owner.id, createdSurface: "ui", topicType: "STANDARD", summary: "Hello", status: "publishing",
    }).returning();
    await db.insert(postTargets).values({ postId: post!.id, orgId: old.orgId, locationId: seeded.id, status: "pending" });

    expect((await fx.importAs(taker, taker.owner.id, [name])).results[0]!.result).toBe("taken_over");

    const calls: string[] = [];
    const spy = new Proxy({}, { get: (_t, m) => (...a: unknown[]) => { calls.push(String(m)); return Promise.reject(new Error(`unexpected Google call ${String(m)} ${a.length}`)); } });
    expect(await processReplyPublish(db, reply!.id, { client: spy as never })).toBe("failed");
    expect((await db.select().from(reviewReplies).where(eq(reviewReplies.id, reply!.id)))[0]).toMatchObject({ status: "failed", failureReason: "location_inactive" });
    await processPostSend(db, { postId: post!.id, occurrence: 0 }, { client: spy as never });
    expect((await db.select().from(postTargets).where(eq(postTargets.postId, post!.id)))[0]).toMatchObject({ status: "skipped", error: "location_inactive" });
    expect(calls).toEqual([]); // nothing reached Google
  });

  it("after a move and a real sync the importer has its own copy of every review; the old org's rows stay on its inactive row", async () => {
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name);
    const mock = new MockGoogleClient();
    mock.addReview(ACCOUNT, name, { starRating: "ONE", comment: "terrible" });
    const fiveName = mock.addReview(ACCOUNT, name, { starRating: "FIVE", comment: "great" });
    // The old org synced both reviews before the move.
    const oldSync = await requestSync(old, seeded.id);
    await processReviewSync(db, oldSync.id, { client: mock });
    const oldRows = await db.select().from(reviews).where(eq(reviews.locationId, seeded.id));
    expect(oldRows).toHaveLength(2);

    const res = (await fx.importAs(taker, taker.owner.id, [name])).results[0]!;
    expect(res.result).toBe("taken_over");
    await syncLocation(taker, res.locationId!, mock);

    const mine = await db.select().from(reviews).where(eq(reviews.locationId, res.locationId!));
    expect(mine.map((r) => r.googleReviewName).sort()).toEqual(oldRows.map((r) => r.googleReviewName).sort());
    expect(mine.every((r) => r.orgId === taker.orgId && r.workspaceId === taker.ws)).toBe(true);
    expect(mine.map((r) => r.id).filter((id) => oldRows.some((o) => o.id === id))).toEqual([]);
    // Old rows untouched: same ids, still the old org, still on the inactive row.
    const after = await db.select().from(reviews).where(eq(reviews.locationId, seeded.id));
    expect(after.map((r) => [r.id, r.orgId, r.locationId, r.syncedAt.getTime()]).sort()).toEqual(oldRows.map((r) => [r.id, r.orgId, r.locationId, r.syncedAt.getTime()]).sort());

    // The negative alert carries the importer's own review id only.
    const alerts = await db.select().from(notifications).where(and(eq(notifications.orgId, taker.orgId), eq(notifications.kind, "review.negative")));
    expect(alerts.length).toBeGreaterThan(0);
    const oneStar = mine.find((r) => r.starRating === 1)!;
    expect(alerts.every((a) => a.link === `/reviews?review=${oneStar.id}`)).toBe(true);
    expect(JSON.stringify(alerts)).not.toContain(oldRows.find((r) => r.starRating === 1)!.id);

    // A Google edit after the move updates only the importer's row.
    const g = { name: fiveName, reviewId: "x", reviewer: { displayName: "R", isAnonymous: false }, starRating: 5, comment: "edited", createTime: oldRows[0]!.createTime.toISOString(), updateTime: new Date(Date.now() + 1000).toISOString() };
    await db.transaction((tx) => upsertReviewsWithChanges(tx, { id: res.locationId!, orgId: taker.orgId, workspaceId: taker.ws }, [g as never]));
    const mineFive = (await db.select().from(reviews).where(and(eq(reviews.locationId, res.locationId!), eq(reviews.googleReviewName, fiveName))))[0]!;
    const oldFive = (await db.select().from(reviews).where(and(eq(reviews.locationId, seeded.id), eq(reviews.googleReviewName, fiveName))))[0]!;
    expect(mineFive.comment).toBe("edited");
    expect(oldFive.comment).toBe("great");

    // The importer can draft a reply to a review it now owns.
    setSharedMockGoogleClient(mock);
    const actor = await loadActor(db, { userId: taker.owner.id, surface: "ui", actorType: "user", orgId: taker.orgId });
    const draft = (await executeAction(db, actor, "reviewReplies.createDraft", { reviewId: mineFive.id, body: "Thank you for the kind words." })) as { reply: { id: string } };
    expect(draft.reply.id).toBeTruthy();
  }, 30_000);

  it("the same applies to Google posts and photos mirrored for the location: each account keeps its own rows", async () => {
    const { googlePosts, googleMedia } = await import("@opengmb/db");
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name);
    const postName = `${ACCOUNT}/${name}/localPosts/${uniq()}`;
    const mediaName = `${ACCOUNT}/${name}/media/${uniq()}`;
    await db.insert(googlePosts).values({ orgId: old.orgId, locationId: seeded.id, googlePostName: postName, topicType: "STANDARD", summary: "p" });
    await db.insert(googleMedia).values({ orgId: old.orgId, locationId: seeded.id, googleMediaName: mediaName, googleUrl: "https://example.test/a.jpg" });
    const res = (await fx.importAs(taker, taker.owner.id, [name])).results[0]!;
    const { syncGooglePosts } = await import("../posts/google-sync");
    const { syncGoogleMedia } = await import("../media/google-sync");
    const mock = {
      listLocalPosts: async () => ({ localPosts: [{ name: postName, topicType: "STANDARD", summary: "p2" }] }),
      listMedia: async () => ({ mediaItems: [{ name: mediaName, mediaFormat: "PHOTO", googleUrl: "https://example.test/b.jpg" }] }),
    };
    const [loc] = await db.select().from(locations).where(eq(locations.id, res.locationId!));
    await syncGooglePosts(db, loc!, mock as never);
    await syncGoogleMedia(db, loc!, mock as never);
    for (const [table, col] of [[googlePosts, googlePosts.locationId], [googleMedia, googleMedia.locationId]] as const) {
      const oldRows = await db.select().from(table).where(eq(col, seeded.id));
      const newRows = await db.select().from(table).where(eq(col, res.locationId!));
      expect(oldRows.map((r) => r.orgId)).toEqual([old.orgId]);
      expect(newRows.map((r) => r.orgId)).toEqual([taker.orgId]);
    }
    expect((await db.select().from(googlePosts).where(eq(googlePosts.locationId, seeded.id)))[0]!.summary).toBe("p");
    expect((await db.select().from(googleMedia).where(eq(googleMedia.locationId, seeded.id)))[0]!.googleUrl).toBe("https://example.test/a.jpg");
  });

  it("a stale or same-owner move queues no email (their notices are unchanged)", async () => {
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const stale = freshLocationName();
    const s1 = await fx.seedLocation(old, stale, { connectionId: null, connectionLostAt: daysAgo(8) });
    expect((await fx.importAs(taker, taker.owner.id, [stale])).results[0]!.result).toBe("taken_over");
    await db.insert(memberships).values({ orgId: old.orgId, userId: taker.owner.id, role: "owner" });
    const mine = freshLocationName();
    const s2 = await fx.seedLocation(old, mine);
    expect((await fx.importAs(taker, taker.owner.id, [mine])).results[0]!.result).toBe("taken_over");
    expect(await emailJobsFor(s1.id)).toHaveLength(0);
    expect(await emailJobsFor(s2.id)).toHaveLength(0);
  });

  it("not importable when Google does not list it for this connection (also: access lost between the picker and the import)", async () => {
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name);
    const res = (await fx.importAs(taker, taker.owner.id, [name], { listed: [] })).results[0]!;
    expect(res.result).toBe("not_found");
    expect((await fx.row(seeded.id)).status).toBe("active");
    expect(await auditOf(old.orgId, "location.released_by_claim")).toHaveLength(0);
    expect(await emailJobsFor(seeded.id)).toHaveLength(0);
    expect((await fx.importAs(taker, taker.owner.id, [name])).results[0]!.result).toBe("taken_over"); // canary
  });

  it("the listing is fetched through the importer's OWN connection, not an injected lister", async () => {
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    await fx.seedLocation(old, name);
    setSharedMockGoogleClient(new ListingMock([name]));
    const create = vi.mocked(factory.createGoogleClient);
    create.mockClear();
    const res = (await fx.importAs(taker, taker.owner.id, [name], { ownClient: true })).results[0]!;
    expect(res.result).toBe("taken_over");
    const used = create.mock.calls.map((c) => c[0].connection as { id?: string; orgId?: string });
    expect(used.length).toBeGreaterThan(0);
    expect(used.every((c) => c.id === taker.connectionId && c.orgId === taker.orgId)).toBe(true);
    // A connection that is not the importer's never lists for it: the old org's connection id is never used.
    expect(used.some((c) => c.id === old.connectionId)).toBe(false);
  });

  it("two organizations importing the same location at once: both read it before either commits, exactly one active owner, emails match the one move", async () => {
    const old = await fx.makeOrg();
    const t1 = await fx.makeOrg();
    const t2 = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name);
    // Hold the old org's audit chain: both imports read the active row, then queue behind the lock before touching anything.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: (pid: number) => void;
    const pidReady = new Promise<number>((r) => (started = r));
    const holder = db.transaction(async (t) => {
      await t.execute(dsql`select pg_advisory_xact_lock(hashtextextended(${old.orgId}::text, 0))`);
      const rows = (await t.execute(dsql`select pg_backend_pid() as pid`)) as unknown as { pid: number }[];
      started(rows[0]!.pid);
      await gate;
    });
    const pid = await pidReady;
    const both = Promise.all([fx.importAs(t1, t1.owner.id, [name]), fx.importAs(t2, t2.owner.id, [name])]);
    for (let i = 0; i < 400; i++) {
      const [r] = await client<{ n: number }[]>`select count(*)::int as n from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`;
      if (r!.n === 2) break;
      if (i === 399) {
        release();
        throw new Error("both imports never queued behind the gate");
      }
      await new Promise((res) => setTimeout(res, 25));
    }
    release();
    await holder;
    const [a, b] = await both;
    const rs = [a.results[0]!, b.results[0]!];
    expect(rs.filter((r) => r.result === "taken_over")).toHaveLength(1);
    expect(rs.find((r) => r.result !== "taken_over")).toMatchObject({ result: "conflict", reason: "lost_race" });
    const active = await activeRowsFor(name);
    expect(active).toHaveLength(1);
    const winner = rs.find((r) => r.result === "taken_over")!;
    expect(active[0]!.id).toBe(winner.locationId);
    // Emails match the actual moves: one job for the one release.
    expect(await emailJobsFor(seeded.id)).toHaveLength(1);
    await drainEmails(seeded.id);
    expect(sent.map((m) => m.to)).toEqual([old.owner.email]);
  }, 30_000);

  it("a second taker moving it again is allowed (Google access is the proof) and the previous importer is emailed", async () => {
    const old = await fx.makeOrg();
    const t1 = await fx.makeOrg();
    const t2 = await fx.makeOrg();
    const name = freshLocationName();
    const s0 = await fx.seedLocation(old, name);
    const r1 = (await fx.importAs(t1, t1.owner.id, [name])).results[0]!;
    await fx.importAs(t2, t2.owner.id, [name]);
    expect((await activeRowsFor(name)).map((r) => r.orgId)).toEqual([t2.orgId]);
    await drainEmails(s0.id);
    await drainEmails(r1.locationId!);
    expect(sent.map((m) => m.to).sort()).toEqual([old.owner.email, t1.owner.email].sort());
  });
});

describe("FX13b: a mock or sample Google proves nothing", () => {
  it("with the mock Google (no proof override) a healthy copy elsewhere is never moved: other_account, nothing queued", async () => {
    setGoogleAccessProof(null); // the real rule: mock mode is no proof
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name);
    expect(await claimStateFor(db, taker.owner.id, taker.orgId, { orgId: old.orgId, connectionId: old.connectionId, connectionLostAt: null })).toBeNull();
    expect((await fx.importAs(taker, taker.owner.id, [name])).results[0]).toMatchObject({ result: "conflict", reason: "other_account" });
    expect((await fx.row(seeded.id)).status).toBe("active");
    expect(await emailJobsFor(seeded.id)).toHaveLength(0);
    // Stale copies still move (that proof is the old account's own state, not the listing).
    const stale = freshLocationName();
    await fx.seedLocation(old, stale, { connectionId: null, connectionLostAt: daysAgo(8) });
    expect((await fx.importAs(taker, taker.owner.id, [stale])).results[0]!.result).toBe("taken_over");
  });
});

describe("FX13b: an automatic (first-run) import moves only a copy confirmed stale", () => {
  const deadToken = () => new GoogleTokenRefreshError(400, { error: "invalid_grant" });
  const lost8 = (id: string) => db.update(googleConnections).set({ accessLostAt: daysAgo(8) }).where(eq(googleConnections.id, id));

  it("a healthy copy listed for this Google account is left for the person to pick; picked by hand it moves", async () => {
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name);
    expect((await fx.importAs(taker, taker.owner.id, [name], { onlyIfStale: true })).results[0]).toMatchObject({ result: "conflict", reason: "other_account" });
    expect((await fx.row(seeded.id)).status).toBe("active");
    expect(await emailJobsFor(seeded.id)).toHaveLength(0);
    expect((await fx.importAs(taker, taker.owner.id, [name])).results[0]!.result).toBe("taken_over");
  });

  it("a copy confirmed stale (connection gone over a week) moves, with no email", async () => {
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name, { connectionId: null, connectionLostAt: daysAgo(8) });
    expect((await fx.importAs(taker, taker.owner.id, [name], { onlyIfStale: true })).results[0]!.result).toBe("taken_over");
    expect(await emailJobsFor(seeded.id)).toHaveLength(0);
  });

  it("access flagged lost and the refresh CONFIRMS it (invalid_grant): moves", async () => {
    resetAccessRecheckMemory();
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    await fx.seedLocation(old, name);
    await lost8(old.connectionId);
    const r = (await fx.importAs(taker, taker.owner.id, [name], { onlyIfStale: true, exchangeToken: async () => { throw deadToken(); } })).results[0]!;
    expect(r.result).toBe("taken_over");
  });

  it("access flagged lost but the refresh WORKS: not stale, so an automatic import does not move it", async () => {
    resetAccessRecheckMemory();
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name);
    await lost8(old.connectionId);
    expect((await fx.importAs(taker, taker.owner.id, [name], { onlyIfStale: true, exchangeToken: async () => undefined })).results[0]).toMatchObject({ result: "conflict", reason: "other_account" });
    expect((await fx.row(seeded.id)).status).toBe("active");
    expect(await emailJobsFor(seeded.id)).toHaveLength(0);
  });

  it("access flagged lost and the refresh is UNSURE (timeout): not confirmed, so an automatic import does not move it", async () => {
    resetAccessRecheckMemory();
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name);
    await lost8(old.connectionId);
    const r = (await fx.importAs(taker, taker.owner.id, [name], { onlyIfStale: true, exchangeToken: async () => { throw new TypeError("fetch failed"); } })).results[0]!;
    expect(r.result).toBe("conflict");
    expect((await fx.row(seeded.id)).status).toBe("active");
    expect(await emailJobsFor(seeded.id)).toHaveLength(0);
  });
});

describe("FX13b email copy", () => {
  it("says what moved, that nothing changed on Google, and to contact support; no dashes as punctuation", () => {
    const m = locationMovedEmail({ orgName: "Acme", locationName: "Joe's Pizza" });
    expect(m.subject).toBe("Joe's Pizza was moved to another OpenGMB account");
    expect(m.text).toContain("Nothing changed on Google");
    expect(m.text).toContain("contact OpenGMB support");
    expect(m.text).not.toMatch(/[–—]/);
  });
});
