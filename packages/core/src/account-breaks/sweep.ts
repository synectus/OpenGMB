/**
 * FB1: the hourly sweep that emails an account's owners and admins once when Google access is removed or Google keeps
 * answering "not found" for a location. It is the ONLY sender: nothing is mailed inline from the sync or the token refresh.
 * Shared (the community edition keeps it); only the admin listing and release of held rows are hosted-only.
 *
 * Safety, in the order a sweep applies it:
 *  1. No BETTER_AUTH_URL: the links would be broken, so nothing is claimed or sent.
 *  2. Baseline: the first sweep after deploy records EVERYTHING already broken as `baseline` (see `baselineBreaks`) and sends
 *     nothing, then sets the monitor_state key. Breaks that exist on deploy day are never mailed.
 *  3. Email not configured: nothing is recorded, so breaks still open when email is set up are mailed then.
 *  4. Cooldown: a subject mailed in the last 7 days gets `skipped_cooldown` for a new episode, never an email.
 *  5. Hold: the distinct ACCOUNTS emailed (with recipients) or holding an unreleased `held` row in the last 24 hours, plus the
 *     accounts with a new break in this sweep, must not exceed ACCOUNT_BREAKS.maxOrgsPerDay. If they do, every new episode of
 *     this sweep is written `held` and nothing is sent. A subject that already has an unreleased `held` row also holds its
 *     new episodes. The platform admin is told on every sweep while held rows exist. An admin releases or dismisses them
 *     (`releaseHeldBreaks`); released rows are sent by the next sweep BEFORE this check.
 *  5b. Stale: access lost more than 7 days before it first qualifies is recorded `skipped_stale`.
 *  6. Send: claim the ledger row (insert `pending`), then mail each recipient. One rejected recipient does not stop the others:
 *     if anyone was delivered the row is `sent` (with the counts) and is never retried. If nobody was delivered the row goes
 *     to `retry` and is tried on the next sweep, up to ACCOUNT_BREAKS.maxAttempts, then `failed`. The sweep itself never
 *     throws for a send failure. A crash between claim and send leaves a `pending` row that blocks that episode: never double-send.
 */
import { createHash } from "node:crypto";
import { and, count, eq, gt, gte, inArray, or } from "drizzle-orm";
import { accountBreakEmails, memberships, monitorState, users, type Db, type Tx } from "@opengmb/db";
import { isUserBlocked } from "../account-state";
import { ACCOUNT_BREAKS } from "../config/account-breaks";
import { emailConfigured, emailFrom, getEmailSender, type SendEmail } from "../email";
import { recordError } from "../monitoring/errors";
import { accessLostEmail, notFoundEmail, type BreakEmail } from "./copy";
import { baselineBreaks, currentBreaks, type CurrentBreak } from "./detect";
import { sanitizeMessage } from "../monitoring/sanitize";

export const ACCOUNT_BREAKS_QUEUE = "account-breaks";
export const ACCOUNT_BREAKS_CRON = "40 * * * *";
export const BASELINE_KEY = "account_breaks:baseline_at";
/** The queue must not retry a failed run by itself: a retry would re-send. Errors are handled inside the sweep. */
export const ACCOUNT_BREAKS_QUEUE_OPTIONS = { retryLimit: 0 } as const;

export type AdminReport = (info: { name: string; message: string }) => Promise<void>;

export type BreakSweepDeps = {
  send?: SendEmail;
  emailOk?: boolean;
  /** BETTER_AUTH_URL; a trailing slash is ignored. Empty: the sweep does nothing. */
  appUrl: string;
  now?: Date;
  /** Restrict the run to these orgs (tests). Requires `baselineKey`. Production leaves it unset. */
  orgIds?: string[];
  /** Tests use their own key so a scoped run never marks the global baseline done. */
  baselineKey?: string;
  /** Where admin-facing problems go. Default: the existing error log and alert path (`recordError`, source worker). */
  reportError?: AdminReport;
};

export type BreakSweepResult = { baselined: number; sent: number; held: number; failed: number };

/**
 * A stable row id per episode, so a retry reuses the same Resend idempotency keys.
 * The episode (`episodeAt`) comes from `access_lost_at` or from review_syncs history; see the EPISODE KEY note in
 * reviews/not-found.ts: pruning review_syncs would change episode keys and re-mail breaks already handled.
 */
function episodeId(b: { kind: string; subjectId: string; episodeAt: Date }): string {
  const h = createHash("sha1").update(`${b.kind}|${b.subjectId}|${b.episodeAt.toISOString()}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

const keyOf = (b: { kind: string; subjectId: string; episodeAt: Date }) => `${b.kind}|${b.subjectId}|${b.episodeAt.getTime()}`;
const subjectKey = (b: { kind: string; subjectId: string }) => `${b.kind}|${b.subjectId}`;
const KIND_LABEL = { google_access_lost: "Google access removed", google_location_not_found: "Google cannot find location" } as const;

function messageFor(b: CurrentBreak, appUrl: string): BreakEmail {
  return b.kind === "google_access_lost"
    ? accessLostEmail({ orgName: b.orgName, googleEmail: b.googleEmail, when: b.episodeAt, activeLocations: b.activeLocations, appUrl })
    : notFoundEmail({ orgName: b.orgName, locationName: b.locationName, locationId: b.subjectId, googleEmail: b.googleEmail, since: b.episodeAt, streak: b.streak, appUrl });
}

/** Verified, not blocked owners and admins of the org, one per person. */
async function recipientsOf(db: Db | Tx, orgId: string): Promise<{ id: string; email: string }[]> {
  const rows = await db
    .selectDistinct({ id: users.id, email: users.email })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.orgId, orgId), inArray(memberships.role, ["owner", "admin"]), eq(users.emailVerified, true)))
    .orderBy(users.id);
  const out: { id: string; email: string }[] = [];
  for (const r of rows) if (!(await isUserBlocked(db, r.id))) out.push(r);
  return out;
}

type Ctx = { db: Db | Tx; send: SendEmail; from: string; appUrl: string; now: Date; report: AdminReport };

/**
 * Mails one claimed (`pending`) row. Returns "sent" (someone was delivered, or nobody is eligible), or "undelivered".
 * Per-recipient failures are counted, never thrown, and never logged with an address.
 */
async function deliver(c: Ctx, b: CurrentBreak, id: string): Promise<"sent" | "undelivered"> {
  const people = await recipientsOf(c.db, b.orgId);
  const mail = messageFor(b, c.appUrl);
  let ok = 0;
  let bad = 0;
  for (const p of people) {
    try {
      await c.send({ from: c.from, to: p.email, subject: mail.subject, html: mail.html, text: mail.text, idempotencyKey: `account-break:${id}:${p.id}` });
      ok++;
    } catch {
      bad++;
    }
  }
  if (people.length > 0 && ok === 0) return "undelivered";
  await c.db.update(accountBreakEmails).set({ status: "sent", recipients: ok, recipientsFailed: bad, sentAt: c.now }).where(eq(accountBreakEmails.id, id));
  if (bad > 0) await c.report({ name: "AccountBreakEmail", message: `${bad} of ${people.length} recipients of a "${KIND_LABEL[b.kind]}" break email could not be emailed (account ${b.orgId}). The others were delivered and are not retried.` });
  return "sent";
}

/** Nobody was delivered: back to `retry`, or `failed` (with one admin error) after the last allowed attempt. Returns true when failed for good. */
async function undelivered(c: Ctx, b: CurrentBreak, id: string, attemptsBefore: number): Promise<boolean> {
  const attempts = attemptsBefore + 1;
  const final = attempts >= ACCOUNT_BREAKS.maxAttempts;
  await c.db.update(accountBreakEmails).set({ status: final ? "failed" : "retry", attempts }).where(eq(accountBreakEmails.id, id));
  if (final) await c.report({ name: "AccountBreakEmail", message: `A "${KIND_LABEL[b.kind]}" break email for account ${b.orgId} could not be delivered to anyone after ${attempts} sweeps and will not be retried. Check /admin/customers?broken=1.` });
  return final;
}

function logLine(r: BreakSweepResult) {
  console.log(`[account-breaks] baselined=${r.baselined} sent=${r.sent} held=${r.held} failed=${r.failed}`);
}

export async function runAccountBreakSweep(db: Db, deps: BreakSweepDeps): Promise<BreakSweepResult> {
  if (deps.orgIds && !deps.baselineKey) {
    throw new Error("runAccountBreakSweep: a scoped call (orgIds) needs an explicit baselineKey, or it could mark the global baseline done");
  }
  const now = deps.now ?? new Date();
  const key = deps.baselineKey ?? BASELINE_KEY;
  const appUrl = deps.appUrl.replace(/\/+$/, "");
  const zero: BreakSweepResult = { baselined: 0, sent: 0, held: 0, failed: 0 };
  if (!appUrl) {
    console.log("[account-breaks] BETTER_AUTH_URL is not set: nothing recorded, nothing sent");
    return zero;
  }
  const report: AdminReport = deps.reportError ?? (async (info) => void (await recordError(db, "worker", info, now)));

  const [state] = await db.select({ value: monitorState.value }).from(monitorState).where(eq(monitorState.key, key));
  if (!state) {
    let baselined = 0;
    const existing = await baselineBreaks(db, { orgIds: deps.orgIds });
    await db.transaction(async (tx) => {
      for (const b of existing) {
        const r = await tx
          .insert(accountBreakEmails)
          .values({ id: episodeId(b), orgId: b.orgId, kind: b.kind, subjectId: b.subjectId, episodeAt: b.episodeAt, status: "baseline" })
          .onConflictDoNothing()
          .returning({ id: accountBreakEmails.id });
        baselined += r.length;
      }
      await tx
        .insert(monitorState)
        .values({ key, value: now.toISOString(), updatedAt: now })
        .onConflictDoUpdate({ target: monitorState.key, set: { value: now.toISOString(), updatedAt: now } });
    });
    const r = { ...zero, baselined };
    logLine(r);
    return r;
  }

  if (!(deps.emailOk ?? emailConfigured())) {
    console.log("[account-breaks] email is not configured: nothing recorded, nothing sent");
    return zero;
  }

  const scope = deps.orgIds ? inArray(accountBreakEmails.orgId, deps.orgIds) : undefined;
  const breaks = await currentBreaks(db, now, { orgIds: deps.orgIds });
  const ledger = breaks.length
    ? await db.select().from(accountBreakEmails).where(inArray(accountBreakEmails.subjectId, [...new Set(breaks.map((b) => b.subjectId))]))
    : [];
  const byEpisode = new Map(ledger.map((r) => [keyOf({ kind: r.kind, subjectId: r.subjectId, episodeAt: r.episodeAt }), r]));

  // A `retry` row (released by an admin, or an earlier undelivered attempt) whose condition has cleared is dismissed.
  const currentKeys = new Set(breaks.map(keyOf));
  const retryRows = await db.select().from(accountBreakEmails).where(and(eq(accountBreakEmails.status, "retry"), scope));
  const cleared = retryRows.filter((r) => !currentKeys.has(keyOf(r)));
  if (cleared.length > 0) await db.update(accountBreakEmails).set({ status: "dismissed" }).where(inArray(accountBreakEmails.id, cleared.map((r) => r.id)));

  const c: Ctx = { db, send: deps.send ?? getEmailSender(), from: emailFrom(), appUrl, now, report };
  let sent = 0;
  let failed = 0;
  /** Claim and mail one break. `existingId` = a `retry` row to claim; otherwise a new `pending` row is inserted. */
  const sendOne = async (b: CurrentBreak, attempts: number, isRetry: boolean) => {
    const id = episodeId(b);
    const claim = isRetry
      ? await db.update(accountBreakEmails).set({ status: "pending" }).where(and(eq(accountBreakEmails.id, id), eq(accountBreakEmails.status, "retry"))).returning({ id: accountBreakEmails.id })
      : await db
          .insert(accountBreakEmails)
          .values({ id, orgId: b.orgId, kind: b.kind, subjectId: b.subjectId, episodeAt: b.episodeAt, status: "pending", createdAt: now })
          .onConflictDoNothing()
          .returning({ id: accountBreakEmails.id });
    if (claim.length === 0) return; // another sweep has it
    try {
      if ((await deliver(c, b, id)) === "sent") sent++;
      else {
        failed++;
        await undelivered(c, b, id, attempts);
      }
    } catch (e) {
      // Unexpected (a database error): the row stays `pending`, which blocks the episode. Never double-send.
      failed++;
      console.error(`[account-breaks] could not process ${b.kind}`, e instanceof Error ? sanitizeMessage(e.message) : e);
    }
  };
  const record = (b: CurrentBreak, status: "held" | "skipped_cooldown" | "skipped_stale") =>
    db
      .insert(accountBreakEmails)
      .values({ id: episodeId(b), orgId: b.orgId, kind: b.kind, subjectId: b.subjectId, episodeAt: b.episodeAt, status, createdAt: now })
      .onConflictDoNothing()
      .returning({ id: accountBreakEmails.id });

  // 1. Released and retried rows go first, BEFORE the hold check, so a release is never re-held. Only while the condition holds.
  for (const b of breaks) {
    const row = byEpisode.get(keyOf(b));
    if (row?.status === "retry") await sendOne(b, row.attempts, true);
  }

  // 2. New episodes: stale, cooldown, then the hold rule.
  const cooldownFrom = now.getTime() - ACCOUNT_BREAKS.cooldownDays * 86_400_000;
  const staleBefore = now.getTime() - ACCOUNT_BREAKS.staleAccessLostDays * 86_400_000;
  const recentlySent = new Set(
    ledger.filter((r) => r.status === "sent" && r.recipients > 0 && r.sentAt && r.sentAt.getTime() >= cooldownFrom).map((r) => subjectKey(r)),
  );
  const heldSubjects = new Set(ledger.filter((r) => r.status === "held").map((r) => subjectKey(r)));
  const fresh: CurrentBreak[] = [];
  for (const b of breaks) {
    if (byEpisode.has(keyOf(b))) continue;
    if (b.kind === "google_access_lost" && b.episodeAt.getTime() < staleBefore) {
      await record(b, "skipped_stale");
      continue;
    }
    if (recentlySent.has(subjectKey(b))) {
      await record(b, "skipped_cooldown");
      continue;
    }
    fresh.push(b);
  }

  // The hold rule: accounts (not episodes) emailed or held in the last 24 hours, plus the accounts with a new break now.
  let toSend = fresh;
  let toHold: CurrentBreak[] = [];
  if (fresh.length > 0) {
    const windowStart = new Date(now.getTime() - ACCOUNT_BREAKS.holdWindowHours * 3_600_000);
    const recent = await db
      .selectDistinct({ orgId: accountBreakEmails.orgId })
      .from(accountBreakEmails)
      .where(
        and(
          scope,
          or(
            and(eq(accountBreakEmails.status, "sent"), gt(accountBreakEmails.recipients, 0), gte(accountBreakEmails.sentAt, windowStart)),
            and(eq(accountBreakEmails.status, "held"), gte(accountBreakEmails.createdAt, windowStart)),
          ),
        ),
      );
    const accounts = new Set([...recent.map((r) => r.orgId), ...fresh.map((b) => b.orgId)]);
    if (accounts.size > ACCOUNT_BREAKS.maxOrgsPerDay) {
      toHold = fresh;
      toSend = [];
    } else {
      toHold = fresh.filter((b) => heldSubjects.has(subjectKey(b)));
      toSend = fresh.filter((b) => !heldSubjects.has(subjectKey(b)));
    }
  }
  let held = 0;
  for (const b of toHold) held += (await record(b, "held")).length;
  for (const b of toSend) await sendOne(b, 0, false);

  // Reported on EVERY sweep while any held row is unreleased; the error path's own hourly window limits the email.
  const [{ n: stillHeld } = { n: 0 }] = await db.select({ n: count() }).from(accountBreakEmails).where(and(eq(accountBreakEmails.status, "held"), scope));
  if (stillHeld > 0) {
    await report({
      name: "AccountBreakEmailsHeld",
      message: `${stillHeld} break emails are held: more than ${ACCOUNT_BREAKS.maxOrgsPerDay} accounts affected within ${ACCOUNT_BREAKS.holdWindowHours} hours usually means a platform problem, not ${stillHeld} customers. Review at /admin/customers?broken=1`,
    });
  }
  const r = { ...zero, sent, held, failed };
  logLine(r);
  return r;
}

/**
 * Hosted admin only (platform action `break_emails.release`): act on one account's `held` rows. NOTHING is sent here.
 *  - "send": a held row whose condition still holds becomes `retry` with `attempts = 0` and `released_at` set; the next hourly
 *    sweep sends it through the normal claim path, before the hold check, so the account limit cannot re-hold it. A row whose
 *    condition has cleared is `dismissed`. Releasing twice queues nothing more.
 *  - "dismiss": every held row of the account becomes `dismissed`.
 */
export async function releaseHeldBreaks(
  db: Db | Tx,
  a: { orgId: string; mode: "send" | "dismiss"; now?: Date },
): Promise<{ queued: number; dismissed: number }> {
  const now = a.now ?? new Date();
  const heldWhere = and(eq(accountBreakEmails.orgId, a.orgId), eq(accountBreakEmails.status, "held"));
  if (a.mode === "dismiss") {
    const r = await db.update(accountBreakEmails).set({ status: "dismissed" }).where(heldWhere).returning({ id: accountBreakEmails.id });
    return { queued: 0, dismissed: r.length };
  }
  const held = await db.select().from(accountBreakEmails).where(heldWhere);
  const current = new Set((await currentBreaks(db, now, { orgIds: [a.orgId] })).map(keyOf));
  let queued = 0;
  let dismissed = 0;
  for (const row of held) {
    const holds = current.has(keyOf(row));
    const r = await db
      .update(accountBreakEmails)
      .set(holds ? { status: "retry", attempts: 0, releasedAt: now } : { status: "dismissed" })
      .where(and(eq(accountBreakEmails.id, row.id), eq(accountBreakEmails.status, "held")))
      .returning({ id: accountBreakEmails.id });
    if (r.length === 0) continue;
    if (holds) queued++;
    else dismissed++;
  }
  return { queued, dismissed };
}
