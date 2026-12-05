// FX6: claiming a stale location under concurrency. Own fixtures and unique Google location ids, so it never meets another file's rows.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { writeAudit } from "../audit";
import { sql } from "drizzle-orm";
import { auditLog, createDb, googleConnections, locations, memberships, notifications, organizations, users } from "@opengmb/db";
import { claimFixtures, daysAgo, freshLocationName, startQueues, type FixtureOrg } from "./claim-fixtures";
import type { PgBoss } from "pg-boss";
import { GoogleTokenRefreshError } from "../google/errors";
import { recheckGoogleAccess, resetAccessRecheckMemory } from "../google/access-recheck";

const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql: client } = createDb(url);
const fx = claimFixtures(db);
let boss: PgBoss;
beforeAll(async () => {
  boss = await startQueues(url);
});
afterAll(async () => {
  await boss.stop();
  await client.end();
});

const STALE = { connectionId: null, connectionLostAt: daysAgo(8) } as const;
const actionsOf = async (orgId: string, action: string) =>
  db.select().from(auditLog).where(and(eq(auditLog.orgId, orgId), eq(auditLog.action, action)));
const activeRowsFor = (name: string) =>
  db.select().from(locations).where(and(eq(locations.googleLocationId, name), eq(locations.status, "active")));

/**
 * Hold one org's audit chain lock on a backend whose PID we know. Imports that need that chain block behind it, and
 * `blockedBehind(pid, n)` waits until exactly those n backends are waiting on OUR pid (not on any other lock in the database).
 */
async function holdAuditChain(orgId: string) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let started!: (pid: number) => void;
  const pidReady = new Promise<number>((r) => (started = r));
  const tx = db.transaction(async (t) => {
    await t.execute(sql`select pg_advisory_xact_lock(hashtextextended(${orgId}::text, 0))`);
    const rows = (await t.execute(sql`select pg_backend_pid() as pid`)) as unknown as { pid: number }[];
    started(rows[0]!.pid);
    await gate;
  });
  const pid = await pidReady;
  return { pid, release: async () => (release(), tx) };
}
async function blockedBehind(gate: { pid: number; release: () => Promise<unknown> }, n: number) {
  for (let i = 0; i < 200; i++) {
    const [r] = await client<{ n: number }[]>`select count(*)::int as n from pg_stat_activity where ${gate.pid}::int = any(pg_blocking_pids(pid))`;
    if (r!.n === n) return;
    await new Promise((res) => setTimeout(res, 25));
  }
  await gate.release(); // never leave the gate held: the imports waiting on it would hold pool connections forever
  throw new Error(`expected exactly ${n} backends blocked behind pid ${gate.pid}`);
}

describe("FX6 claim: two takers at once", () => {
  it("two takers blocked behind one gate: exactly one takes it, the other is lost_race, one release row", async () => {
    const old = await fx.makeOrg();
    const t1 = await fx.makeOrg();
    const t2 = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name, STALE);
    // Both imports read the old copy as active, then queue for the old org's audit chain, which we hold.
    const gate = await holdAuditChain(old.orgId);
    const a = fx.importAs(t1, t1.owner.id, [name]);
    const b = fx.importAs(t2, t2.owner.id, [name]);
    await blockedBehind(gate, 2);
    await gate.release();
    const [ra, rb] = (await Promise.all([a, b])).map((r) => r.results[0]!);
    const winner = ra!.result === "taken_over" ? t1 : t2;
    const loser = winner === t1 ? t2 : t1;
    const won = winner === t1 ? ra! : rb!;
    const lost = winner === t1 ? rb! : ra!;
    expect(won.result).toBe("taken_over");
    expect(lost).toMatchObject({ result: "conflict", reason: "lost_race" });
    const act = await activeRowsFor(name);
    expect(act).toHaveLength(1);
    expect(act[0]!.orgId).toBe(winner.orgId);
    expect((await fx.row(seeded.id)).status).toBe("inactive");
    // Canary: the release really was audited once, in the old org's log; the loser's log has no claim or release.
    expect(await actionsOf(old.orgId, "location.released_by_claim")).toHaveLength(1);
    expect(await actionsOf(winner.orgId, "location.claimed")).toHaveLength(1);
    expect(await actionsOf(loser.orgId, "location.claimed")).toHaveLength(0);
    expect(await actionsOf(loser.orgId, "location.released_by_claim")).toHaveLength(0);
  });

  it("two imports from the same org blocked behind one gate: one takes it, the other is lost_race, one release row", async () => {
    const old = await fx.makeOrg();
    const t = await fx.makeOrg();
    const name = freshLocationName();
    await fx.seedLocation(old, name, STALE);
    // Both imports lock the two orgs' chains in sorted order, so hold whichever sorts first: both queue on it directly.
    const gate = await holdAuditChain([old.orgId, t.orgId].sort()[0]!);
    const a = fx.importAs(t, t.owner.id, [name]);
    const b = fx.importAs(t, t.owner.id, [name]);
    await blockedBehind(gate, 2);
    await gate.release();
    const rs = (await Promise.all([a, b])).map((r) => r.results[0]!);
    expect(rs.filter((r) => r.result === "taken_over")).toHaveLength(1);
    expect(rs.find((r) => r.result !== "taken_over")).toMatchObject({ result: "conflict", reason: "lost_race" });
    expect(await actionsOf(old.orgId, "location.released_by_claim")).toHaveLength(1);
    expect(await activeRowsFor(name)).toHaveLength(1);
  });

  it("a busy row in a two-item import loses only that item: the outer transaction stays usable", async () => {
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const busy = freshLocationName();
    const free = freshLocationName();
    const seeded = await fx.seedLocation(old, busy, STALE);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    const holder = db.transaction(async (tx) => {
      await tx.update(locations).set({ updatedAt: new Date() }).where(eq(locations.id, seeded.id));
      held();
      await gate;
    });
    await holding;
    let rs;
    try {
      rs = (await fx.importAs(taker, taker.owner.id, [busy, free])).results;
    } finally {
      release();
      await holder;
    }
    expect(rs[0]).toMatchObject({ locationName: busy, result: "conflict", reason: "lost_race" });
    expect(rs[1]).toMatchObject({ locationName: free, result: "imported" });
    expect((await fx.row(seeded.id)).status).toBe("active");
    expect(await actionsOf(taker.orgId, "location_import.completed")).toHaveLength(1); // the import itself committed
  });

  it("a busy row (the owner relinking, removing or disconnecting) is never waited for: lost_race at once, no deadlock, nothing released", async () => {
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name, STALE);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    // The old org's relink: row lock first, then ITS audit chain (the reverse of the importer's order), committed only after the importer is done.
    const relink = db.transaction(async (tx) => {
      await tx.update(locations).set({ connectionId: old.connectionId, connectionLostAt: null }).where(eq(locations.id, seeded.id));
      held();
      await gate;
      await writeAudit(tx, { orgId: old.orgId, actorUserId: null, actorType: "system", surface: "worker", action: "location.relinked", entityType: "location", entityId: seeded.id });
    });
    await holding;
    // Awaited while the relink still holds the row: if the import waited for it, this would hang (and the gate never opens).
    const res = (await fx.importAs(taker, taker.owner.id, [name])).results[0]!;
    expect(res).toMatchObject({ result: "conflict", reason: "lost_race" });
    release();
    await relink; // no 40P01: the importer let go of the old org's audit chain when it finished
    expect((await fx.row(seeded.id)).status).toBe("active");
    expect(await actionsOf(old.orgId, "location.released_by_claim")).toHaveLength(0);
    // The relink is committed now, so the copy is linked and healthy: a retry moves it on the importer's Google access (FX13b).
    expect((await fx.importAs(taker, taker.owner.id, [name])).results[0]).toMatchObject({ result: "taken_over" });
  });

  it("if placing the location fails after the release, the release and its audit row are rolled back", async () => {
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name, STALE);
    const mine = await fx.seedLocation(taker, name, { status: "inactive" });
    // Reactivating the importer's own removed row hits the one-active-row rule, as when a third party got in first.
    await client.unsafe(`create or replace function fx6_fail_reactivate() returns trigger language plpgsql as $$ begin
      if new.id = '${mine.id}' and new.status = 'active' then raise exception 'duplicate' using errcode = '23505'; end if; return new; end $$`);
    await client.unsafe(`create trigger fx6_fail_reactivate_${mine.id.replaceAll("-", "")} before update on locations for each row execute function fx6_fail_reactivate()`);
    try {
      const res = (await fx.importAs(taker, taker.owner.id, [name])).results[0]!;
      expect(res.result).toBe("conflict");
    } finally {
      await client.unsafe(`drop trigger fx6_fail_reactivate_${mine.id.replaceAll("-", "")} on locations`);
    }
    expect((await fx.row(seeded.id)).status).toBe("active");
    expect(await actionsOf(old.orgId, "location.released_by_claim")).toHaveLength(0);
    expect((await fx.row(mine.id)).status).toBe("inactive");
  });

  it("takers going in opposite directions, both queued on the same chain, never deadlock", async () => {
    const x: FixtureOrg = await fx.makeOrg();
    const y: FixtureOrg = await fx.makeOrg();
    const lx = freshLocationName();
    const ly = freshLocationName();
    await fx.seedLocation(x, lx, STALE);
    await fx.seedLocation(y, ly, STALE);
    const own1 = freshLocationName();
    const own2 = freshLocationName();
    // Each importer imports a plain new location first (an audit write in its own org), then takes the other org's.
    // Hold the chain of whichever org sorts first: both imports queue on it before writing anything, which is the
    // order that used to deadlock (each held its own chain while waiting for the other's).
    const first = [x.orgId, y.orgId].sort()[0]!;
    const gate = await holdAuditChain(first);
    const a = fx.importAs(x, x.owner.id, [own1, ly]);
    const b = fx.importAs(y, y.owner.id, [own2, lx]);
    await blockedBehind(gate, 2);
    await gate.release();
    const [rx, ry] = await Promise.all([a, b]);
    expect(rx.results.map((r) => r.result)).toEqual(["imported", "taken_over"]);
    expect(ry.results.map((r) => r.result)).toEqual(["imported", "taken_over"]);
  }, 30_000);
});

describe("FX6 claim: the old organization is told", () => {
  const noticesOf = (orgId: string) =>
    db.select().from(notifications).where(and(eq(notifications.orgId, orgId), eq(notifications.kind, "location.moved")));

  it("a stale takeover notifies the old org's owners and admins (not managers), in plain words that name nothing of the importer", async () => {
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name, STALE);
    const res = (await fx.importAs(taker, taker.owner.id, [name])).results[0]!;
    expect(res.result).toBe("taken_over");
    const got = await noticesOf(old.orgId);
    // Canary: the rows exist, so the checks below inspected something.
    expect(got.map((n) => n.userId).sort()).toEqual([old.owner.id, old.admin.id].sort());
    const [first] = got;
    expect(first!.title).toBe(`Loc ${name} was moved to another OpenGMB account because your Google connection had been lost for more than 7 days`);
    expect(first!.link).toBe(`/locations/${seeded.id}`);
    const [takerOrg] = await db.select().from(organizations).where(eq(organizations.id, taker.orgId));
    const blob = JSON.stringify(got);
    for (const secret of [taker.orgId, takerOrg!.name, taker.owner.id, taker.owner.email, taker.admin.email, res.locationId!]) expect(blob).not.toContain(secret);
    expect(await noticesOf(taker.orgId)).toHaveLength(0);
    // A second import of the same location changes nothing and sends nothing more.
    await fx.importAs(taker, taker.owner.id, [name]);
    expect(await noticesOf(old.orgId)).toHaveLength(2);
  });

  it("the same person moving it between their own accounts: says so, and the audit row names them as the actor", async () => {
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    await db.insert(memberships).values({ orgId: old.orgId, userId: taker.owner.id, role: "owner" });
    const name = freshLocationName();
    await fx.seedLocation(old, name); // healthy and linked: only the same-owner rule applies
    const res = (await fx.importAs(taker, taker.owner.id, [name])).results[0]!;
    expect(res.result).toBe("taken_over");
    const notices = await noticesOf(old.orgId);
    expect(notices.map((x) => x.userId).sort()).toEqual([old.owner.id, old.admin.id, taker.owner.id].sort());
    const titleOf = (id: string) => notices.find((x) => x.userId === id)!.title;
    expect(titleOf(taker.owner.id)).toBe(`You moved Loc ${name} to your other OpenGMB account`);
    // The account's other owners and admins are told an owner moved it, not which one and not where.
    for (const u of [old.owner.id, old.admin.id]) {
      expect(titleOf(u)).toBe(`Loc ${name} was moved to another OpenGMB account by an owner of this account`);
      expect(titleOf(u)).not.toContain(taker.owner.email);
    }
    const [released] = await db.select().from(auditLog).where(and(eq(auditLog.orgId, old.orgId), eq(auditLog.action, "location.released_by_claim")));
    expect(released).toMatchObject({ actorUserId: taker.owner.id, actorType: "user" });
    // A takeover of a stale copy stays a system action.
    const old2 = await fx.makeOrg();
    const name2 = freshLocationName();
    await fx.seedLocation(old2, name2, STALE);
    await fx.importAs(taker, taker.owner.id, [name2]);
    const [r2] = await db.select().from(auditLog).where(and(eq(auditLog.orgId, old2.orgId), eq(auditLog.action, "location.released_by_claim")));
    expect(r2).toMatchObject({ actorUserId: null, actorType: "system" });
  });

  it("a lost race sends no notice (it rolled back with the release)", async () => {
    const old = await fx.makeOrg();
    const t1 = await fx.makeOrg();
    const t2 = await fx.makeOrg();
    const name = freshLocationName();
    await fx.seedLocation(old, name, STALE);
    await Promise.all([fx.importAs(t1, t1.owner.id, [name]), fx.importAs(t2, t2.owner.id, [name])]);
    expect(await noticesOf(old.orgId)).toHaveLength(2); // one release, owner + admin
  });
});

describe("FX6 import: the client that was picked", () => {
  it("a location removed in client W is not brought back into client W2: exists_inactive names W, nothing changes", async () => {
    const o = await fx.makeOrg();
    const name = freshLocationName();
    const removed = await fx.seedLocation(o, name, { status: "inactive" });
    const res = (await fx.importAs(o, o.owner.id, [name], { workspaceId: o.ws2 })).results[0]!;
    expect(res).toEqual({ locationName: name, result: "exists_inactive", locationId: removed.id, workspaceName: "W" });
    expect(await fx.row(removed.id)).toMatchObject({ status: "inactive", workspaceId: o.ws });
    expect(await db.select().from(locations).where(eq(locations.googleLocationId, name))).toHaveLength(1);
    // Picking the client it was removed from brings it back.
    const back = (await fx.importAs(o, o.owner.id, [name])).results[0]!;
    expect(back).toMatchObject({ result: "reactivated", locationId: removed.id });
    expect(await fx.row(removed.id)).toMatchObject({ status: "active", workspaceId: o.ws });
  });

  it("a stale copy elsewhere is taken into the importer's own removed row in the same client (history kept)", async () => {
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const stale = await fx.seedLocation(old, name, STALE);
    const mine = await fx.seedLocation(taker, name, { status: "inactive" });
    const res = (await fx.importAs(taker, taker.owner.id, [name])).results[0]!;
    expect(res).toMatchObject({ result: "taken_over", locationId: mine.id });
    expect(await fx.row(mine.id)).toMatchObject({ status: "active", connectionId: taker.connectionId, connectionLostAt: null });
    expect((await fx.row(stale.id)).status).toBe("inactive");
    expect(await actionsOf(taker.orgId, "location.claimed")).toHaveLength(1);
    expect(await actionsOf(old.orgId, "location.released_by_claim")).toHaveLength(1);
    expect(await activeRowsFor(name)).toHaveLength(1);
  });

  it("a stale copy elsewhere is NOT taken when the importer's own removed row is in another client: exists_inactive, nothing released", async () => {
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const stale = await fx.seedLocation(old, name, STALE);
    const mine = await fx.seedLocation(taker, name, { status: "inactive" });
    const res = (await fx.importAs(taker, taker.owner.id, [name], { workspaceId: taker.ws2 })).results[0]!;
    expect(res).toMatchObject({ result: "exists_inactive", locationId: mine.id, workspaceName: "W" });
    expect((await fx.row(stale.id)).status).toBe("active");
    expect(await actionsOf(old.orgId, "location.released_by_claim")).toHaveLength(0);
    expect(await db.select().from(notifications).where(and(eq(notifications.orgId, old.orgId), eq(notifications.kind, "location.moved")))).toHaveLength(0);
  });
});

describe("FX6 claim: roles through the worker import path", () => {
  it("an owner of the old org who is only a manager in the importing org moves a healthy copy on Google access, not as the same person", async () => {
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name);
    const u = `u-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await db.insert(users).values({ id: u, name: "M", email: `${u}@example.test`, emailVerified: true });
    await db.insert(memberships).values([
      { orgId: old.orgId, userId: u, role: "owner" },
      { orgId: taker.orgId, userId: u, role: "manager" },
    ]);
    const res = (await fx.importAs(taker, u, [name])).results[0]!;
    expect(res.result).toBe("taken_over");
    expect((await fx.row(seeded.id)).status).toBe("inactive");
    // Not the "same person" case: the audit row is a system row with the Google-access reason, and nobody is named as the actor.
    const [released] = await actionsOf(old.orgId, "location.released_by_claim");
    expect(released).toMatchObject({ actorUserId: null, actorType: "system" });
    expect(released!.after).toMatchObject({ reason: "moved_by_google_access" });
    // Canary: made an owner of the importing org too, a second healthy copy is moved as the same person.
    await db.update(memberships).set({ role: "owner" }).where(and(eq(memberships.orgId, taker.orgId), eq(memberships.userId, u)));
    const name2 = freshLocationName();
    const seeded2 = await fx.seedLocation(old, name2);
    expect((await fx.importAs(taker, u, [name2])).results[0]!.result).toBe("taken_over");
    const [r2] = (await actionsOf(old.orgId, "location.released_by_claim")).filter((a) => a.entityId === seeded2.id);
    expect(r2).toMatchObject({ actorUserId: u, actorType: "user" });
  });
});

describe("FX6 import: each conflict says what it is", () => {
  it("another client of the same org: other_client with the client's name; another healthy account: moved on Google access", async () => {
    const o = await fx.makeOrg();
    const other = await fx.makeOrg();
    const inClient = freshLocationName();
    const inAccount = freshLocationName();
    await fx.seedLocation({ ...o, ws: o.ws2 }, inClient);
    await fx.seedLocation(other, inAccount);
    const rs = (await fx.importAs(o, o.owner.id, [inClient, inAccount])).results;
    expect(rs[0]).toMatchObject({ result: "conflict", reason: "other_client", workspaceName: "W2" });
    expect(rs[1]).toMatchObject({ result: "taken_over" });
    expect(rs[1]!.workspaceName).toBeUndefined(); // names nothing of the other account
  });
});

const deadToken = () => new GoogleTokenRefreshError(400, { error: "invalid_grant" });

describe("FX6 claim: a false invalid_grant is rechecked once", () => {
  const lost8 = (orgConnectionId: string) => db.update(googleConnections).set({ accessLostAt: daysAgo(8) }).where(eq(googleConnections.id, orgConnectionId));
  const lostAt = async (id: string) => (await db.select().from(googleConnections).where(eq(googleConnections.id, id)))[0]!.accessLostAt;

  it("a refresh that works clears the flag, so the copy is not stale: it is moved on Google access, not as a stale copy", async () => {
    resetAccessRecheckMemory();
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name);
    await lost8(old.connectionId);
    let calls = 0;
    const res = (await fx.importAs(taker, taker.owner.id, [name], { exchangeToken: async () => void calls++ })).results[0]!;
    expect(calls).toBe(1); // canary: the refresh really ran
    expect(res).toMatchObject({ result: "taken_over" });
    expect(await lostAt(old.connectionId)).toBeNull();
    expect((await fx.row(seeded.id)).status).toBe("inactive");
    const [released] = await actionsOf(old.orgId, "location.released_by_claim");
    expect(released!.after).toMatchObject({ reason: "moved_by_google_access" });
  });

  it("a refresh that fails leaves the flag, and the copy is taken", async () => {
    resetAccessRecheckMemory();
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    await fx.seedLocation(old, name);
    await lost8(old.connectionId);
    const res = (await fx.importAs(taker, taker.owner.id, [name], { exchangeToken: async () => { throw deadToken(); } })).results[0]!;
    expect(res.result).toBe("taken_over");
    expect(await lostAt(old.connectionId)).not.toBeNull();
  });

  it("at most one refresh per connection per hour", async () => {
    resetAccessRecheckMemory();
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    await fx.seedLocation(old, name);
    await lost8(old.connectionId);
    let calls = 0;
    const exchangeToken = async () => {
      calls++;
      throw deadToken();
    };
    const [c] = await db.select().from(googleConnections).where(eq(googleConnections.id, old.connectionId));
    expect(await recheckGoogleAccess(db, c!, { exchange: exchangeToken })).toBe("lost");
    expect(await recheckGoogleAccess(db, c!, { exchange: exchangeToken })).toBe("lost"); // the remembered answer, no second call
    expect(calls).toBe(1);
    // An hour later it may try again.
    expect(await recheckGoogleAccess(db, c!, { exchange: exchangeToken, now: Date.now() + 61 * 60 * 1000 })).toBe("lost");
    expect(calls).toBe(2);
    // A connection that was not flagged long enough is not refreshed at all.
    const fresh = await fx.makeOrg();
    const name2 = freshLocationName();
    await fx.seedLocation(fresh, name2);
    await db.update(googleConnections).set({ accessLostAt: daysAgo(2) }).where(eq(googleConnections.id, fresh.connectionId));
    calls = 0;
    await fx.importAs(taker, taker.owner.id, [name2], { exchangeToken });
    expect(calls).toBe(0);
  });
  it.each([
    ["a timeout", () => new Error("The operation was aborted due to timeout")],
    ["a network failure", () => new TypeError("fetch failed")],
    ["a 503 from Google", () => new GoogleTokenRefreshError(503, null)],
    ["a 429 from Google", () => new GoogleTokenRefreshError(429, { error: "rate_limit_exceeded" })],
    ["an answer we do not know", () => new GoogleTokenRefreshError(400, { error: "something_new" })],
  ])("%s proves nothing: the flag stays, the try is not remembered, and the move is not worded as stale", async (_n, failure) => {
    resetAccessRecheckMemory();
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name);
    await lost8(old.connectionId);
    let calls = 0;
    const flaky = async () => {
      calls++;
      throw failure();
    };
    const first = (await fx.importAs(taker, taker.owner.id, [name], { exchangeToken: flaky })).results[0]!;
    // The importer's Google access is the proof (FX13b), so the move happens; only the reason is not "stale", because it was not confirmed.
    expect(first.result).toBe("taken_over");
    expect(calls).toBe(1);
    expect((await fx.row(seeded.id)).status).toBe("inactive");
    expect((await actionsOf(old.orgId, "location.released_by_claim"))[0]!.after).toMatchObject({ reason: "moved_by_google_access" });
    expect(await lostAt(old.connectionId)).not.toBeNull(); // not cleared, not decided
    // Not remembered: another location on the same connection tries the refresh again.
    const name2 = freshLocationName();
    await fx.seedLocation(old, name2);
    await fx.importAs(taker, taker.owner.id, [name2], { exchangeToken: flaky });
    expect(calls).toBe(2);
  });

  it("a location the importer's Google list did not return never triggers a refresh of another org's token", async () => {
    resetAccessRecheckMemory();
    const old = await fx.makeOrg();
    const taker = await fx.makeOrg();
    const name = freshLocationName();
    const seeded = await fx.seedLocation(old, name);
    await lost8(old.connectionId);
    let calls = 0;
    const res = (await fx.importAs(taker, taker.owner.id, [name], { listed: [], exchangeToken: async () => void calls++ })).results[0]!;
    expect(res.result).toBe("not_found");
    expect(calls).toBe(0);
    expect(await lostAt(old.connectionId)).not.toBeNull();
    expect((await fx.row(seeded.id)).status).toBe("active");
    // Canary: listed, the same request does refresh.
    await fx.importAs(taker, taker.owner.id, [name], { exchangeToken: async () => void calls++ });
    expect(calls).toBe(1);
  });
});
