import { afterAll, describe, expect, it, vi } from "vitest";
import { eq, inArray, like, sql as sqlTag } from "drizzle-orm";
import { accountBreakEmails, errorEvents, googleConnections, locations, memberships, monitorState, organizations, reviewSyncs, users, workspaces } from "@opengmb/db";
import { setEmailSender, type EmailMessage } from "../email";
import { releaseHeldBreaks, runAccountBreakSweep, ACCOUNT_BREAKS_CRON, ACCOUNT_BREAKS_QUEUE, BASELINE_KEY } from "./sweep";
import { db, makeOrg, sql, uniq, type Org } from "../performance-fixture";

afterAll(async () => { await sql.end(); });

const H = 3_600_000;
const base = Date.UTC(2031, 8, 1, 0, 0);
const at = (h: number) => new Date(base + h * H);
const NOW = at(200);
let totalSent = 0;

/** A fake sender that records every message, and can be told to fail for one address. */
function fakeSender(failFor?: string) {
  const sent: EmailMessage[] = [];
  const send = async (m: EmailMessage) => {
    if (failFor && m.to === failFor) throw new Error("boom");
    sent.push(m);
  };
  return { sent, send };
}

async function addUser(orgId: string, role: "owner" | "admin" | "manager", verified = true) {
  const id = `u-${uniq()}`;
  await db.insert(users).values({ id, name: "T", email: `${id}@example.test`, emailVerified: verified });
  await db.insert(memberships).values({ orgId, userId: id, role });
  return { id, email: `${id}@example.test` };
}

/** An org with: a verified owner (makeOrg's owner), a verified admin, a manager, an unverified admin. Returns the emails that should be told. */
async function orgWithStaff() {
  const o = await makeOrg();
  // verified client viewers and a verified manager prove the exclusion is by role, not by verification
  for (const u of [o.owner, o.manager, o.viewerA, o.viewerB]) await db.update(users).set({ emailVerified: true }).where(eq(users.id, u.userId));
  const [ownerRow] = await db.select().from(users).where(eq(users.id, o.owner.userId));
  const admin = await addUser(o.orgId, "admin");
  await addUser(o.orgId, "manager");
  await addUser(o.orgId, "admin", false);
  return { o, told: [ownerRow!.email, admin.email].sort() };
}

/** A connection that lost access at hour `h`, with `locations` active locations (0 = none). */
const loseAccess = async (o: Org, h: number, locationCount = 1) => {
  const [c] = await db
    .insert(googleConnections)
    .values({ orgId: o.orgId, userId: (await addUser(o.orgId, "manager")).id, googleAccountId: `g-${uniq()}`, googleAccountEmail: `g-${uniq()}@example.test`, refreshTokenEnc: "enc", scopes: [], accessLostAt: at(h) })
    .returning();
  for (let i = 0; i < locationCount; i++) await addLocation(o, c!.id);
  return c!;
};
const addLocation = async (o: Org, connectionId: string) => {
  const [l] = await db.insert(locations).values({ orgId: o.orgId, workspaceId: o.wsA, connectionId, name: `locations/${uniq()}`, googleLocationId: `locations/${uniq()}`, title: "Extra", status: "active" }).returning();
  return l!;
};
const notFound = async (o: Org, locationId: string, hours: number[]) => {
  for (const h of hours) await db.insert(reviewSyncs).values({ orgId: o.orgId, locationId, status: "failed", error: "google_location_not_found", createdAt: at(h), finishedAt: at(h) });
};
const rowsOf = (orgId: string) => db.select().from(accountBreakEmails).where(eq(accountBreakEmails.orgId, orgId)).orderBy(accountBreakEmails.createdAt, accountBreakEmails.id);
/** Admin alerts the sweep reported, by message. */
const alerts: string[] = [];
const reportError = async (info: { name: string; message: string }) => void alerts.push(`${info.name}: ${info.message}`);
const sweep = (orgId: string, key: string, f: ReturnType<typeof fakeSender>, over: Partial<Parameters<typeof runAccountBreakSweep>[1]> = {}) =>
  runAccountBreakSweep(db, { send: f.send, emailOk: true, appUrl: "https://app.example.test/", now: NOW, orgIds: [orgId], baselineKey: key, reportError, ...over });

describe("constants", () => {
  it("the job is hourly at :40", () => {
    expect(ACCOUNT_BREAKS_CRON).toBe("40 * * * *");
    expect(ACCOUNT_BREAKS_QUEUE).toBe("account-breaks");
    expect(BASELINE_KEY).toBe("account_breaks:baseline_at");
  });
});

describe("the baseline: conditions that exist when FB1 ships are never emailed", () => {
  it("first run baselines a flagged connection and a not-found location, sends nothing, and later sweeps stay silent", async () => {
    const { o } = await orgWithStaff();
    const key = `test:baseline:${uniq()}`;
    const f = fakeSender();
    const [conn] = await db.select().from(googleConnections).where(eq(googleConnections.orgId, o.orgId));
    await db.update(googleConnections).set({ accessLostAt: at(10) }).where(eq(googleConnections.id, conn!.id));
    await notFound(o, o.locB.id, [180, 184, 188]);

    expect(await sweep(o.orgId, key, f)).toMatchObject({ baselined: 2, sent: 0, failed: 0 });
    const rows = await rowsOf(o.orgId);
    expect(rows.map((r) => r.status)).toEqual(["baseline", "baseline"]);
    expect(rows.map((r) => r.kind).sort()).toEqual(["google_access_lost", "google_location_not_found"]);
    const [state] = await db.select().from(monitorState).where(eq(monitorState.key, key));
    expect(state?.value).toBeTruthy();
    expect(f.sent).toHaveLength(0);

    // production keeps syncing: more not-found failures, a failure for another reason, then not-found again. Same episode, still silent.
    await notFound(o, o.locB.id, [190, 192]);
    await db.insert(reviewSyncs).values({ orgId: o.orgId, locationId: o.locB.id, status: "failed", error: "google_fetch_failed", createdAt: at(194), finishedAt: at(194) });
    await notFound(o, o.locB.id, [196, 198, 200]);
    // the same two conditions on every later sweep, even hours later: still silent
    for (const later of [NOW, new Date(NOW.getTime() + 24 * H), new Date(NOW.getTime() + 72 * H)]) {
      expect(await sweep(o.orgId, key, f, { now: later })).toMatchObject({ baselined: 0, sent: 0, failed: 0 });
    }
    expect(f.sent).toHaveLength(0);
    expect(await rowsOf(o.orgId)).toHaveLength(2);
  });

  it("a new condition after the baseline is emailed once to each owner and admin, and never again", async () => {
    const { o, told } = await orgWithStaff();
    const key = `test:new:${uniq()}`;
    const f = fakeSender();
    const [conn] = await db.select().from(googleConnections).where(eq(googleConnections.orgId, o.orgId));
    await db.update(googleConnections).set({ accessLostAt: at(10) }).where(eq(googleConnections.id, conn!.id));
    await sweep(o.orgId, key, f); // baseline
    expect(f.sent).toHaveLength(0);

    const fresh = await loseAccess(o, 150);
    await notFound(o, o.locA1.id, [190, 194, 198]);
    const r = await sweep(o.orgId, key, f);
    expect(r).toMatchObject({ baselined: 0, sent: 2, failed: 0 });
    totalSent += r.sent;

    // two conditions x two recipients; never the manager, the unverified admin, or anyone else
    expect(f.sent).toHaveLength(4);
    const byKind = (subject: RegExp) => f.sent.filter((m) => subject.test(m.subject)).map((m) => m.to).sort();
    expect(byKind(/^Google access was removed for /)).toEqual(told);
    expect(byKind(/^Google returned "not found" for /)).toEqual(told);
    const rows = (await rowsOf(o.orgId)).filter((x) => x.status !== "baseline");
    expect(rows).toHaveLength(2);
    expect(rows.every((x) => x.status === "sent" && x.recipients === 2 && x.sentAt)).toBe(true);
    for (const m of f.sent) {
      const row = rows.find((x) => m.idempotencyKey.startsWith(`account-break:${x.id}:`));
      expect(row, m.idempotencyKey).toBeTruthy();
    }
    expect(new Set(f.sent.map((m) => m.idempotencyKey)).size).toBe(4);
    expect(f.sent.every((m) => m.html.includes("OpenGMB") && m.text.length > 0)).toBe(true);
    const lostMail = f.sent.find((m) => m.subject.startsWith("Google access was removed"))!;
    expect(lostMail.subject).toBe(`Google access was removed for ${fresh.googleAccountEmail}`);
    expect(lostMail.text).toContain("Reconnect Google: https://app.example.test/settings/google");

    // later sweeps send nothing
    for (const later of [NOW, new Date(NOW.getTime() + 2 * H)]) expect(await sweep(o.orgId, key, f, { now: later })).toMatchObject({ sent: 0, baselined: 0 });
    expect(f.sent).toHaveLength(4);
  });

  it("a condition that clears and then recurs after the cooldown is a new episode and emails once more", async () => {
    const { o } = await orgWithStaff();
    const key = `test:recur:${uniq()}`;
    const f = fakeSender();
    const T1 = new Date(NOW.getTime() + 8 * 24 * H);
    const T2 = new Date(NOW.getTime() + 16 * 24 * H);
    await sweep(o.orgId, key, f); // baseline of a healthy org: nothing
    const conn = await loseAccess(o, 150);
    const lost = (await sweep(o.orgId, key, f)).sent;
    totalSent += lost;
    expect(lost).toBe(1);
    expect(f.sent).toHaveLength(2);

    await db.update(googleConnections).set({ accessLostAt: null }).where(eq(googleConnections.id, conn.id));
    expect((await sweep(o.orgId, key, f, { now: T1 })).sent).toBe(0);
    await db.update(googleConnections).set({ accessLostAt: at(380) }).where(eq(googleConnections.id, conn.id));
    expect((await sweep(o.orgId, key, f, { now: T1 })).sent).toBe(1);
    expect(f.sent).toHaveLength(4);
    expect((await sweep(o.orgId, key, f, { now: T1 })).sent).toBe(0);

    // not found: three failures, a good sync, three failures again (the second run is 8 days after the first email)
    await notFound(o, o.locA1.id, [382, 386, 390]);
    expect((await sweep(o.orgId, key, f, { now: T1 })).sent).toBe(1);
    await db.insert(reviewSyncs).values({ orgId: o.orgId, locationId: o.locA1.id, status: "done", createdAt: at(391), finishedAt: at(391) });
    expect((await sweep(o.orgId, key, f, { now: T1 })).sent).toBe(0);
    await notFound(o, o.locA1.id, [572, 576, 580]);
    expect((await sweep(o.orgId, key, f, { now: T2 })).sent).toBe(1);
    expect((await sweep(o.orgId, key, f, { now: T2 })).sent).toBe(0);
    expect(f.sent).toHaveLength(8);
    totalSent += 2;
  });
});

describe("sending", () => {
  it("email not configured: after the baseline the sweep writes nothing and sends nothing", async () => {
    const { o } = await orgWithStaff();
    const key = `test:noemail:${uniq()}`;
    const f = fakeSender();
    await sweep(o.orgId, key, f);
    await loseAccess(o, 150);
    expect(await sweep(o.orgId, key, f, { emailOk: false })).toMatchObject({ baselined: 0, sent: 0 });
    expect(f.sent).toHaveLength(0);
    expect((await rowsOf(o.orgId)).filter((r) => r.status !== "baseline")).toEqual([]);
    // email set up later: the break that is still open is emailed then
    expect((await sweep(o.orgId, key, f)).sent).toBe(1);
    totalSent += 1;
  });

  it("the baseline is written even when email is not configured", async () => {
    const { o } = await orgWithStaff();
    const key = `test:noemail-baseline:${uniq()}`;
    await loseAccess(o, 150);
    const f = fakeSender();
    expect(await sweep(o.orgId, key, f, { emailOk: false })).toMatchObject({ baselined: 1, sent: 0 });
    expect(await sweep(o.orgId, key, f)).toMatchObject({ baselined: 0, sent: 0 });
    expect(f.sent).toHaveLength(0);
  });

  it("an org with no verified owner or admin gets a sent row with 0 recipients, and no mail", async () => {
    const o = await makeOrg(); // makeOrg's owner is not email-verified
    const key = `test:norecip:${uniq()}`;
    const f = fakeSender();
    await sweep(o.orgId, key, f);
    await loseAccess(o, 150);
    expect(await sweep(o.orgId, key, f)).toMatchObject({ sent: 1 });
    expect(f.sent).toHaveLength(0);
    const sentRows = (await rowsOf(o.orgId)).filter((r) => r.status === "sent");
    expect(sentRows).toHaveLength(1);
    expect(sentRows[0]!.recipients).toBe(0);
  });
});

const logs = () => vi.spyOn(console, "log").mockImplementation(() => {});

/** A tiny org: a verified admin, one workspace and (when `lostAt` is given) a lost connection with one active location. */
async function miniOrg(lostAtHour?: number) {
  const [org] = await db.insert(organizations).values({ name: `mini-${uniq()}` }).returning();
  const orgId = org!.id;
  const [ws] = await db.insert(workspaces).values({ orgId, name: "A" }).returning();
  const admin = await addUser(orgId, "admin");
  const o = { orgId, wsA: ws!.id } as unknown as Org;
  const lose = async (h: number) => loseAccess(o, h);
  if (lostAtHour !== undefined) await lose(lostAtHour);
  return { o, orgId, admin, lose };
}
const statusesOf = async (orgIds: string[]) => (await db.select().from(accountBreakEmails).where(inArray(accountBreakEmails.orgId, orgIds))).map((r) => r.status);
const sweepMany = (orgIds: string[], key: string, f: ReturnType<typeof fakeSender>, over: Partial<Parameters<typeof runAccountBreakSweep>[1]> = {}) =>
  runAccountBreakSweep(db, { send: f.send, emailOk: true, appUrl: "https://app.example.test/", now: NOW, orgIds, baselineKey: key, reportError, ...over });

describe("safety hold: a rolling 24 hour window over accounts (item 1)", () => {
  it("15 accounts arriving 6, 5 and 4 over three hourly sweeps: the first wave already crosses the limit, so nothing is sent and all 15 are held", async () => {
    const orgs = await Promise.all(Array.from({ length: 15 }, () => miniOrg()));
    const ids = orgs.map((x) => x.orgId);
    const key = `test:hold15:${uniq()}`;
    const f = fakeSender();
    await sweepMany(ids, key, f);
    alerts.length = 0;
    let held = 0;
    for (const [i, wave] of [orgs.slice(0, 6), orgs.slice(6, 11), orgs.slice(11, 15)].entries()) {
      for (const x of wave) await x.lose(150 + i);
      held += (await sweepMany(ids, key, f, { now: new Date(NOW.getTime() + i * H) })).held;
    }
    expect(f.sent.length).toBeLessThanOrEqual(5);
    expect(f.sent).toHaveLength(0);
    expect(held).toBe(15);
    expect((await statusesOf(ids)).filter((s) => s === "held")).toHaveLength(15);
    expect(alerts).toHaveLength(3); // reported on every sweep while held rows exist
  });

  it("accounts crossing the limit part way: the first 3 are emailed, the later ones are held", async () => {
    const orgs = await Promise.all(Array.from({ length: 9 }, () => miniOrg()));
    const ids = orgs.map((x) => x.orgId);
    const key = `test:holdpart:${uniq()}`;
    const f = fakeSender();
    await sweepMany(ids, key, f);
    let sent = 0;
    for (const [i, wave] of [orgs.slice(0, 3), orgs.slice(3, 7), orgs.slice(7, 9)].entries()) {
      for (const x of wave) await x.lose(150 + i);
      const r = await sweepMany(ids, key, f, { now: new Date(NOW.getTime() + i * H) });
      sent += r.sent;
      expect(r.sent).toBe(i === 0 ? 3 : 0);
      expect(r.held).toBe(i === 0 ? 0 : wave.length);
    }
    totalSent += sent;
    expect(f.sent).toHaveLength(3);
    expect((await statusesOf(ids)).sort()).toEqual([...Array(3).fill("sent"), ...Array(6).fill("held")].sort());
  });

  it("one agency with 6 broken connections is one account: all 6 are emailed", async () => {
    const { o } = await orgWithStaff();
    const key = `test:hold-oneorg:${uniq()}`;
    const f = fakeSender();
    await sweep(o.orgId, key, f);
    alerts.length = 0;
    for (let i = 0; i < 6; i++) await loseAccess(o, 150 + i);
    const r = await sweep(o.orgId, key, f);
    totalSent += r.sent;
    expect(r).toMatchObject({ sent: 6, held: 0 });
    expect(f.sent).toHaveLength(12);
    expect(alerts).toEqual([]);
  });

  it("the day after a hold, with the held rows dismissed and nothing sent, a single new break is sent", async () => {
    const orgs = await Promise.all(Array.from({ length: 6 }, () => miniOrg()));
    const extra = await miniOrg();
    const ids = [...orgs.map((x) => x.orgId), extra.orgId];
    const key = `test:holdday:${uniq()}`;
    const f = fakeSender();
    await sweepMany(ids, key, f);
    for (const x of orgs) await x.lose(150);
    expect(await sweepMany(ids, key, f)).toMatchObject({ held: 6, sent: 0 });
    for (const x of orgs) await releaseHeldBreaks(db, { orgId: x.orgId, mode: "dismiss", now: NOW });
    await extra.lose(150);
    const next = new Date(NOW.getTime() + 25 * H);
    const r = await sweepMany(ids, key, f, { now: next });
    totalSent += r.sent;
    expect(r).toMatchObject({ sent: 1, held: 0 });
    expect(f.sent.map((m) => m.to)).toEqual([extra.admin.email]);
  });

  it("with held rows still unreleased inside 24 hours, a new single break is held too", async () => {
    const orgs = await Promise.all(Array.from({ length: 6 }, () => miniOrg()));
    const extra = await miniOrg();
    const ids = [...orgs.map((x) => x.orgId), extra.orgId];
    const key = `test:holdnext:${uniq()}`;
    const f = fakeSender();
    await sweepMany(ids, key, f);
    for (const x of orgs) await x.lose(150);
    expect(await sweepMany(ids, key, f)).toMatchObject({ held: 6, sent: 0 });
    await extra.lose(151);
    expect(await sweepMany(ids, key, f, { now: new Date(NOW.getTime() + 2 * H) })).toMatchObject({ held: 1, sent: 0 });
    expect(f.sent).toHaveLength(0);
    // after 24 hours without a release the window has passed: the next new break goes out
    const later = await miniOrg();
    ids.push(later.orgId);
    await later.lose(150);
    expect(await sweepMany(ids, key, f, { now: new Date(NOW.getTime() + 26 * H) })).toMatchObject({ sent: 1, held: 0 });
    totalSent += 1;
  });

  it("while a subject has an unreleased held row, a new episode of it is held even when the account count is low", async () => {
    const { o } = await orgWithStaff();
    const key = `test:subjectheld:${uniq()}`;
    const f = fakeSender();
    await sweep(o.orgId, key, f);
    const c = await loseAccess(o, 100);
    await db.insert(accountBreakEmails).values({ orgId: o.orgId, kind: "google_access_lost", subjectId: c.id, episodeAt: at(50), status: "held", createdAt: NOW });
    expect(await sweep(o.orgId, key, f)).toMatchObject({ held: 1, sent: 0 });
    expect(f.sent).toHaveLength(0);
  });

  it("released rows are queued without sending, then the next sweep sends exactly one email per row, even when the account limit is exceeded", async () => {
    const orgs = await Promise.all(Array.from({ length: 7 }, () => miniOrg()));
    const ids = orgs.map((x) => x.orgId);
    const key = `test:release:${uniq()}`;
    const f = fakeSender();
    await sweepMany(ids, key, f);
    for (const x of orgs) await x.lose(150);
    expect(await sweepMany(ids, key, f)).toMatchObject({ held: 7 });
    const r1 = await releaseHeldBreaks(db, { orgId: orgs[0]!.orgId, mode: "send", now: NOW });
    expect(r1).toEqual({ queued: 1, dismissed: 0 });
    expect(f.sent).toHaveLength(0); // nothing is sent by the release
    const [queued] = await db.select().from(accountBreakEmails).where(eq(accountBreakEmails.orgId, orgs[0]!.orgId));
    expect(queued).toMatchObject({ status: "retry", attempts: 0 });
    expect(queued!.releasedAt).toBeInstanceOf(Date);
    // a double release queues nothing more
    expect(await releaseHeldBreaks(db, { orgId: orgs[0]!.orgId, mode: "send", now: NOW })).toEqual({ queued: 0, dismissed: 0 });
    const r = await sweepMany(ids, key, f, { now: new Date(NOW.getTime() + H) });
    totalSent += r.sent;
    expect(r).toMatchObject({ sent: 1, held: 0 });
    expect(f.sent.map((m) => m.to)).toEqual([orgs[0]!.admin.email]);
    await sweepMany(ids, key, f, { now: new Date(NOW.getTime() + 2 * H) });
    expect(f.sent).toHaveLength(1);
    expect((await statusesOf(ids)).sort()).toEqual(["held", "held", "held", "held", "held", "held", "sent"]);
  });

  it("a delivery failure after release goes through the normal retry path and never back to held; a cleared condition is dismissed on release", async () => {
    const orgs = await Promise.all(Array.from({ length: 6 }, () => miniOrg()));
    const ids = orgs.map((x) => x.orgId);
    const key = `test:releasefail:${uniq()}`;
    const f = fakeSender();
    await sweepMany(ids, key, f);
    for (const x of orgs) await x.lose(150);
    await sweepMany(ids, key, f);
    await db.update(googleConnections).set({ accessLostAt: null }).where(eq(googleConnections.orgId, orgs[1]!.orgId));
    expect(await releaseHeldBreaks(db, { orgId: orgs[1]!.orgId, mode: "send", now: NOW })).toEqual({ queued: 0, dismissed: 1 });
    await releaseHeldBreaks(db, { orgId: orgs[0]!.orgId, mode: "send", now: NOW });
    const bad = fakeSender(orgs[0]!.admin.email);
    await sweepMany(ids, key, bad, { now: new Date(NOW.getTime() + H) });
    expect(bad.sent).toHaveLength(0);
    const rows = await db.select().from(accountBreakEmails).where(eq(accountBreakEmails.orgId, orgs[0]!.orgId));
    expect(rows.map((r) => `${r.status}:${r.attempts}`)).toEqual(["retry:1"]);
    const ok = fakeSender();
    await sweepMany(ids, key, ok, { now: new Date(NOW.getTime() + 2 * H) });
    expect(ok.sent.map((m) => m.to)).toEqual([orgs[0]!.admin.email]);
    totalSent += 1;
  });

  it("dismiss sends nothing, even on a later sweep", async () => {
    const orgs = await Promise.all(Array.from({ length: 6 }, () => miniOrg()));
    const ids = orgs.map((x) => x.orgId);
    const key = `test:dismiss:${uniq()}`;
    const f = fakeSender();
    await sweepMany(ids, key, f);
    for (const x of orgs) await x.lose(150);
    await sweepMany(ids, key, f);
    expect(await releaseHeldBreaks(db, { orgId: orgs[0]!.orgId, mode: "dismiss", now: NOW })).toEqual({ queued: 0, dismissed: 1 });
    await sweepMany(ids, key, f, { now: new Date(NOW.getTime() + H) });
    expect(f.sent).toHaveLength(0);
  });
});

describe("the hold alert repeats while held rows exist (item 3)", () => {
  it("every sweep reports while held rows exist and stops once none remain; the real recordError path counts each one", async () => {
    const orgs = await Promise.all(Array.from({ length: 6 }, () => miniOrg()));
    const ids = orgs.map((x) => x.orgId);
    const key = `test:holdalert:${uniq()}`;
    const f = fakeSender();
    await sweepMany(ids, key, f);
    for (const x of orgs) await x.lose(150);
    const countRows = async () => Number((await db.select({ n: sqlTag<number>`coalesce(sum(${errorEvents.count}), 0)` }).from(errorEvents).where(like(errorEvents.message, "AccountBreakEmailsHeld%")))[0]!.n);
    const before = await countRows();
    const real = { reportError: undefined as undefined };
    await sweepMany(ids, key, f, real); // held 6, reported through the default path
    await sweepMany(ids, key, f, { ...real, now: new Date(NOW.getTime() + H) });
    await sweepMany(ids, key, f, { ...real, now: new Date(NOW.getTime() + 2 * H) });
    expect(await countRows()).toBe(before + 3);
    for (const x of orgs) await releaseHeldBreaks(db, { orgId: x.orgId, mode: "dismiss", now: NOW });
    await sweepMany(ids, key, f, { ...real, now: new Date(NOW.getTime() + 3 * H) });
    expect(await countRows()).toBe(before + 3);
  });
});

describe("partial failure (item 2)", () => {
  it("one recipient delivered and one rejected: the row is sent with both counts, the delivered person is never mailed again, one error is recorded, the sweep does not throw", async () => {
    const { o, told } = await orgWithStaff();
    const key = `test:partial:${uniq()}`;
    await sweep(o.orgId, key, fakeSender());
    alerts.length = 0;
    await loseAccess(o, 150);
    const f = fakeSender(told[1]);
    const r = await sweep(o.orgId, key, f);
    totalSent += r.sent;
    expect(r.sent).toBe(1);
    const [row] = (await rowsOf(o.orgId)).filter((x) => x.status !== "baseline");
    expect(row).toMatchObject({ status: "sent", recipients: 1, recipientsFailed: 1 });
    expect(f.sent.map((m) => m.to)).toEqual([told[0]]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).not.toContain("@");
    for (const later of [NOW, new Date(NOW.getTime() + 25 * H), new Date(NOW.getTime() + 60 * H)]) await sweep(o.orgId, key, f, { now: later });
    expect(f.sent.map((m) => m.to)).toEqual([told[0]]);
    expect(alerts).toHaveLength(1);
  });

  it("everyone rejected: retried on three sweeps, then failed with one admin error, then silence; no sweep throws", async () => {
    const { o } = await orgWithStaff();
    const key = `test:allfail:${uniq()}`;
    await sweep(o.orgId, key, fakeSender());
    alerts.length = 0;
    await loseAccess(o, 150);
    let attempts = 0;
    const send = async () => { attempts++; throw new Error("boom"); };
    const statusOf = async () => (await rowsOf(o.orgId)).filter((x) => x.status !== "baseline").map((x) => `${x.status}:${x.attempts}`);
    await sweep(o.orgId, key, { sent: [], send });
    expect(await statusOf()).toEqual(["retry:1"]);
    await sweep(o.orgId, key, { sent: [], send });
    expect(await statusOf()).toEqual(["retry:2"]);
    expect(alerts).toEqual([]);
    await sweep(o.orgId, key, { sent: [], send });
    expect(await statusOf()).toEqual(["failed:3"]);
    expect(alerts).toHaveLength(1);
    const before = attempts;
    for (let i = 1; i <= 3; i++) await sweep(o.orgId, key, { sent: [], send }, { now: new Date(NOW.getTime() + i * 30 * H) });
    expect(attempts).toBe(before);
    expect(alerts).toHaveLength(1);
    expect(await statusOf()).toEqual(["failed:3"]);
  });
});

describe("baseline covers everything already broken (item 3)", () => {
  it("[not_found, fetch_failed, not_found] at baseline time is baselined and never emailed as more not-found failures arrive", async () => {
    const { o } = await orgWithStaff();
    const key = `test:b1:${uniq()}`;
    const f = fakeSender();
    await notFound(o, o.locA1.id, [10]);
    await db.insert(reviewSyncs).values({ orgId: o.orgId, locationId: o.locA1.id, status: "failed", error: "google_fetch_failed", createdAt: at(14), finishedAt: at(14) });
    await notFound(o, o.locA1.id, [18]);
    expect(await sweep(o.orgId, key, f)).toMatchObject({ baselined: 1, sent: 0 });
    await notFound(o, o.locA1.id, [22, 26, 30]);
    expect(await sweep(o.orgId, key, f)).toMatchObject({ baselined: 0, sent: 0, held: 0 });
    expect(f.sent).toHaveLength(0);
    expect((await rowsOf(o.orgId)).map((r) => r.status)).toEqual(["baseline"]);
  });

  it("a single not-found failure 10 minutes old at baseline time is baselined and not emailed for that episode", async () => {
    const { o } = await orgWithStaff();
    const key = `test:b2:${uniq()}`;
    const f = fakeSender();
    await db.insert(reviewSyncs).values({ orgId: o.orgId, locationId: o.locA1.id, status: "failed", error: "google_location_not_found", createdAt: new Date(NOW.getTime() - 10 * 60_000), finishedAt: new Date(NOW.getTime() - 10 * 60_000) });
    expect(await sweep(o.orgId, key, f)).toMatchObject({ baselined: 1, sent: 0 });
    await notFound(o, o.locA1.id, [202, 204]);
    expect(await sweep(o.orgId, key, f, { now: new Date(NOW.getTime() + 20 * H) })).toMatchObject({ sent: 0 });
    expect(f.sent).toHaveLength(0);
  });
});

describe("cooldown (item 4)", () => {
  it("a location that flaps three times in two days gets one email; the later episodes are recorded as skipped_cooldown", async () => {
    const { o } = await orgWithStaff();
    const key = `test:cool:${uniq()}`;
    const f = fakeSender();
    await sweep(o.orgId, key, f, { now: at(1) });
    const loc = o.locA1.id;
    const done = (h: number) => db.insert(reviewSyncs).values({ orgId: o.orgId, locationId: loc, status: "done", createdAt: at(h), finishedAt: at(h) });
    await notFound(o, loc, [0, 4, 8]);
    const first = await sweep(o.orgId, key, f, { now: at(20) });
    totalSent += first.sent;
    expect(first.sent).toBe(1);
    await done(22);
    await notFound(o, loc, [24, 28, 32]);
    expect(await sweep(o.orgId, key, f, { now: at(40) })).toMatchObject({ sent: 0 });
    await done(42);
    await notFound(o, loc, [44, 48, 52]);
    expect(await sweep(o.orgId, key, f, { now: at(60) })).toMatchObject({ sent: 0 });
    expect(f.sent).toHaveLength(2); // one email, two recipients
    expect((await rowsOf(o.orgId)).map((r) => r.status).sort()).toEqual(["sent", "skipped_cooldown", "skipped_cooldown"]);
    expect(await sweep(o.orgId, key, f, { now: at(70) })).toMatchObject({ sent: 0 });
  });
});

describe("config guards (items 5, 6, 7, 8)", () => {
  it("an empty appUrl sends nothing, claims nothing, sets no baseline and logs one line", async () => {
    const { o } = await orgWithStaff();
    const key = `test:nourl:${uniq()}`;
    const f = fakeSender();
    await loseAccess(o, 150);
    const spy = logs();
    const r = await sweep(o.orgId, key, f, { appUrl: "" });
    const lines = spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[account-breaks]"));
    spy.mockRestore();
    expect(r).toMatchObject({ baselined: 0, sent: 0, held: 0, failed: 0 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("BETTER_AUTH_URL");
    expect(await rowsOf(o.orgId)).toEqual([]);
    expect(await db.select().from(monitorState).where(eq(monitorState.key, key))).toEqual([]);
  });

  it("a connection with 0 active locations is not emailed and records nothing; it is emailed once it gains a location", async () => {
    const { o, told } = await orgWithStaff();
    const key = `test:noloc:${uniq()}`;
    const f = fakeSender();
    await sweep(o.orgId, key, f);
    const conn = await loseAccess(o, 150, 0);
    expect(await sweep(o.orgId, key, f)).toMatchObject({ sent: 0, held: 0 });
    expect(await rowsOf(o.orgId)).toEqual([]);
    await addLocation(o, conn.id);
    const r = await sweep(o.orgId, key, f);
    totalSent += r.sent;
    expect(r.sent).toBe(1);
    expect(f.sent.map((m) => m.to).sort()).toEqual(told);
  });

  it("a scoped call without an explicit baselineKey throws, so it can never mark the global baseline", async () => {
    const { o } = await orgWithStaff();
    const before = await db.select().from(monitorState).where(eq(monitorState.key, BASELINE_KEY));
    await expect(runAccountBreakSweep(db, { appUrl: "https://app.example.test", orgIds: [o.orgId], emailOk: true, send: fakeSender().send })).rejects.toThrow(/baselineKey/);
    expect(await db.select().from(monitorState).where(eq(monitorState.key, BASELINE_KEY))).toEqual(before);
  });

  it("every sweep prints its counts", async () => {
    const { o } = await orgWithStaff();
    const key = `test:log:${uniq()}`;
    const f = fakeSender();
    await loseAccess(o, 150);
    const spy = logs();
    await sweep(o.orgId, key, f);
    await loseAccess(o, 160);
    await sweep(o.orgId, key, f);
    const lines = spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[account-breaks]"));
    spy.mockRestore();
    totalSent += 1;
    expect(lines).toEqual(["[account-breaks] baselined=1 sent=0 held=0 failed=0", "[account-breaks] baselined=0 sent=1 held=0 failed=0"]);
  });
});

describe("stale dates (item 4)", () => {
  it("a location with an open not-found run at baseline time is baselined even when inactive, and is not emailed when reactivated", async () => {
    const { o } = await orgWithStaff();
    const key = `test:inactive:${uniq()}`;
    const f = fakeSender();
    await notFound(o, o.locAOff.id, [100, 104, 108]); // locAOff is inactive
    expect(await sweep(o.orgId, key, f)).toMatchObject({ baselined: 1, sent: 0 });
    await db.update(locations).set({ status: "active" }).where(eq(locations.id, o.locAOff.id));
    await notFound(o, o.locAOff.id, [190, 194, 198]); // fresh failures after reactivation, same open run
    expect(await sweep(o.orgId, key, f)).toMatchObject({ sent: 0, held: 0 });
    expect(f.sent).toHaveLength(0);
  });

  it("an old not-found run (newest failure over 24 hours old) is never emailed, even though it was not there at baseline", async () => {
    const { o } = await orgWithStaff();
    const key = `test:oldrun:${uniq()}`;
    const f = fakeSender();
    await sweep(o.orgId, key, f);
    await notFound(o, o.locA1.id, [100, 104, 108]); // NOW is hour 200
    expect(await sweep(o.orgId, key, f)).toMatchObject({ sent: 0, held: 0 });
    expect(await rowsOf(o.orgId)).toEqual([]);
  });

  it("access lost more than 7 days before the connection first qualifies is recorded skipped_stale, a recent one is emailed", async () => {
    const { o, told } = await orgWithStaff();
    const key = `test:stale:${uniq()}`;
    const f = fakeSender();
    await sweep(o.orgId, key, f);
    const old = await loseAccess(o, 0, 0); // lost at hour 0, now is hour 200 (8.3 days), no active location yet
    expect(await sweep(o.orgId, key, f)).toMatchObject({ sent: 0 });
    await addLocation(o, old.id); // gains its first active location long after access was lost
    expect(await sweep(o.orgId, key, f)).toMatchObject({ sent: 0, held: 0 });
    expect((await rowsOf(o.orgId)).map((r) => r.status)).toEqual(["skipped_stale"]);
    expect(f.sent).toHaveLength(0);
    await loseAccess(o, 150); // 50 hours ago: recent
    const r = await sweep(o.orgId, key, f);
    totalSent += r.sent;
    expect(r.sent).toBe(1);
    expect(f.sent.map((m) => m.to).sort()).toEqual(told);
  });
});

describe("cooldown and recipients (item 5)", () => {
  it("a sent row with 0 recipients does not start the cooldown", async () => {
    const o = await makeOrg(); // the owner is not verified yet
    const key = `test:zero-cool:${uniq()}`;
    const f = fakeSender();
    await sweep(o.orgId, key, f);
    const loc = o.locA1.id;
    await notFound(o, loc, [180, 184, 188]);
    expect(await sweep(o.orgId, key, f, { now: at(196) })).toMatchObject({ sent: 1 });
    expect(f.sent).toHaveLength(0); // nobody to tell
    await db.update(users).set({ emailVerified: true }).where(eq(users.id, o.owner.userId));
    await db.insert(reviewSyncs).values({ orgId: o.orgId, locationId: loc, status: "done", createdAt: at(197), finishedAt: at(197) });
    await notFound(o, loc, [198, 202, 206]);
    const r = await sweep(o.orgId, key, f, { now: at(214) });
    totalSent += r.sent;
    expect(r.sent).toBe(1);
    expect(f.sent).toHaveLength(1);
  });
});

describe("the real email seam", () => {
  it("with no deps.send or deps.emailOk the sweep uses setEmailSender", async () => {
    const { o, told } = await orgWithStaff();
    const key = `test:seam:${uniq()}`;
    const f = fakeSender();
    const run = () => runAccountBreakSweep(db, { appUrl: "https://app.example.test", now: NOW, orgIds: [o.orgId], baselineKey: key });
    setEmailSender(f.send, true);
    try {
      await run();
      await loseAccess(o, 150);
      const r = await run();
      totalSent += r.sent;
      expect(r.sent).toBe(1);
      expect(f.sent.map((m) => m.to).sort()).toEqual(told);
      setEmailSender(f.send, false);
      await loseAccess(o, 160);
      expect((await run()).sent).toBe(0);
      expect(f.sent).toHaveLength(2);
    } finally {
      setEmailSender(null);
    }
  });
});

describe("fail on zero", () => {
  it("the file sent at least one break email in total", () => {
    console.log(`[account-breaks] ${totalSent} break claims sent in this file`);
    expect(totalSent).toBeGreaterThan(0);
  });
});
