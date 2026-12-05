import { sql } from "drizzle-orm";
import type { Db, Tx } from "@opengmb/db";
import { ACCOUNT_BREAKS } from "../config/account-breaks";
import { REVIEWS_CONFIG } from "../config/reviews";

/** The error code the review sync records when Google answers "not found" for a location (OPS3). */
export const GOOGLE_NOT_FOUND_CODE = "google_location_not_found";

/**
 * Active locations among `locationIds` whose newest settled (not pending) review sync failed with google_location_not_found,
 * by name. One query on the review_syncs (location_id, finished_at desc) index; it runs on Home, so it stays small.
 * The caller passes only the locations the person may see, so no other workspace's name is ever returned.
 */
export async function locationsNotFoundAmong(db: Db | Tx, locationIds: string[]): Promise<{ id: string; name: string }[]> {
  if (locationIds.length === 0) return [];
  const ids = sql.join(locationIds.map((i) => sql`${i}::uuid`), sql`, `);
  const rows = (await db.execute(sql`
    select l.id, coalesce(nullif(l.title, ''), l.name) as name
    from locations l
    cross join lateral (
      select s.status, s.error from review_syncs s
      where s.location_id = l.id and s.status <> 'pending'
      order by s.finished_at desc nulls last, s.created_at desc, s.id desc limit 1
    ) newest
    where l.id in (${ids}) and l.status = 'active' and newest.status = 'failed' and newest.error = ${GOOGLE_NOT_FOUND_CODE}
    order by name, l.id`)) as unknown as { id: string; name: string }[];
  return rows.map((r) => ({ id: r.id, name: r.name }));
}

/**
 * EPISODE KEY: `since` below (and in `locationsNotFoundOpen`) is the break email's episode key. It is computed from
 * review_syncs history, so pruning or archiving review_syncs rows would shift it and make a break already emailed (or
 * baselined) look like a NEW episode. Do not prune review_syncs without moving the episode key somewhere durable first.
 */
export type NotFoundStreak = {
  orgId: string;
  locationId: string;
  workspaceId: string;
  name: string;
  connectionId: string | null;
  streak: number;
  since: Date;
};

/**
 * FB1: active locations whose `minRuns` newest settled review syncs ALL failed with google_location_not_found, and whose
 * current not-found run began (its first failure after the last good sync) at least `minSpanMs` ago. Reviews sync every
 * 2 hours, so 3 runs is about 6 hours; the span floor stops three quick manual syncs from counting. `since` is the
 * episode a break email is keyed on. A run whose newest failure is older than `recentMs` (24 hours) is never reported: an old
 * stale run must not be emailed as if it were new. Shared: the community edition sends the same email.
 */
export async function locationsNotFoundStreak(
  db: Db | Tx,
  opts: { minRuns?: number; minSpanMs?: number; recentMs?: number; now?: Date } = {},
): Promise<NotFoundStreak[]> {
  const { minRuns = 3, minSpanMs = 6 * 3_600_000, recentMs = ACCOUNT_BREAKS.recentFailureHours * 3_600_000, now = new Date() } = opts;
  const cutoff = new Date(now.getTime() - minSpanMs).toISOString();
  const recentCutoff = new Date(now.getTime() - recentMs).toISOString();
  const rows = (await db.execute(sql`
    select l.org_id, l.id as location_id, l.workspace_id, coalesce(nullif(l.title, ''), l.name) as name, l.connection_id,
           recent.n as streak, since.at as since
    from locations l
    cross join lateral (
      select count(*)::int as n, bool_and(s.status = 'failed' and s.error = ${GOOGLE_NOT_FOUND_CODE}) as all_nf
      from (select status, error from review_syncs s
            where s.location_id = l.id and s.status <> 'pending'
            order by s.finished_at desc nulls last, s.created_at desc, s.id desc limit ${minRuns}) s
    ) recent
    cross join lateral (
      select min(f.finished_at) as at, max(f.finished_at) as last_at from review_syncs f
      where f.location_id = l.id and f.status = 'failed' and f.error = ${GOOGLE_NOT_FOUND_CODE}
        and f.finished_at > coalesce((select max(d.finished_at) from review_syncs d
                                      where d.location_id = l.id and d.status = 'done'), '-infinity'::timestamptz)
    ) since
    where l.status = 'active' and recent.n = ${minRuns} and recent.all_nf
      and since.at is not null and since.at <= ${cutoff}::timestamptz
      and since.last_at >= ${recentCutoff}::timestamptz
    order by l.org_id, l.id`)) as unknown as {
    org_id: string; location_id: string; workspace_id: string; name: string; connection_id: string | null; streak: number; since: string | Date;
  }[];
  return rows.map((r) => ({
    orgId: r.org_id,
    locationId: r.location_id,
    workspaceId: r.workspace_id,
    name: r.name,
    connectionId: r.connection_id,
    streak: r.streak,
    since: new Date(r.since),
  }));
}

export type NotFoundOpen = { orgId: string; locationId: string; since: Date };

/**
 * FB1 baseline only: every location, active or not, with an open not-found run, in any org (suspended included), ignoring the 3-run and
 * 6-hour thresholds and other failure codes in between. Open = the newest settled sync did not succeed and there is at least
 * one google_location_not_found failure after the last good sync. `since` is the same value `locationsNotFoundStreak` computes,
 * so later sweeps see the same episode. See the EPISODE KEY note above.
 */
export async function locationsNotFoundOpen(db: Db | Tx, opts: { orgIds?: string[] } = {}): Promise<NotFoundOpen[]> {
  const scope = opts.orgIds && opts.orgIds.length ? sql`and l.org_id in (${sql.join(opts.orgIds.map((i) => sql`${i}::uuid`), sql`, `)})` : opts.orgIds ? sql`and false` : sql``;
  const rows = (await db.execute(sql`
    select l.org_id, l.id as location_id, since.at as since
    from locations l
    cross join lateral (
      select s.status from review_syncs s
      where s.location_id = l.id and s.status <> 'pending'
      order by s.finished_at desc nulls last, s.created_at desc, s.id desc limit 1
    ) newest
    cross join lateral (
      select min(f.finished_at) as at from review_syncs f
      where f.location_id = l.id and f.status = 'failed' and f.error = ${GOOGLE_NOT_FOUND_CODE}
        and f.finished_at > coalesce((select max(d.finished_at) from review_syncs d
                                      where d.location_id = l.id and d.status = 'done'), '-infinity'::timestamptz)
    ) since
    where newest.status = 'failed' and since.at is not null ${scope}
    order by l.org_id, l.id`)) as unknown as { org_id: string; location_id: string; since: string | Date }[];
  return rows.map((r) => ({ orgId: r.org_id, locationId: r.location_id, since: new Date(r.since) }));
}

/**
 * FX11: the locations to leave alone while Google keeps answering "not found". Same streak as the FB1 break email (the 3 newest
 * settled review syncs all not found, the run's first failure at least 6 hours old), but without its 24 hour "recent" cap: the
 * backoff probes about once a day, so a cap would end the backoff on its own; the config keeps the probe inside FB1's cap. Each location maps to the finish
 * time of its newest settled sync. A done sync, or a newer failure with another code, ends it at once. Read only; it never
 * touches the break email's episode key.
 */
export async function locationsInNotFoundBackoff(db: Db | Tx, opts: { now?: Date } = {}): Promise<Map<string, Date>> {
  const { now = new Date() } = opts;
  const cutoff = new Date(now.getTime() - 6 * 3_600_000).toISOString();
  const rows = (await db.execute(sql`
    select l.id as location_id, recent.last_at
    from locations l
    cross join lateral (
      select count(*)::int as n, bool_and(s.status = 'failed' and s.error = ${GOOGLE_NOT_FOUND_CODE}) as all_nf, max(s.at) as last_at
      from (select status, error, coalesce(finished_at, created_at) as at from review_syncs s
            where s.location_id = l.id and s.status <> 'pending'
            order by s.finished_at desc nulls last, s.created_at desc, s.id desc limit 3) s
    ) recent
    cross join lateral (
      select min(f.finished_at) as at from review_syncs f
      where f.location_id = l.id and f.status = 'failed' and f.error = ${GOOGLE_NOT_FOUND_CODE}
        and f.finished_at > coalesce((select max(d.finished_at) from review_syncs d
                                      where d.location_id = l.id and d.status = 'done'), '-infinity'::timestamptz)
    ) since
    where l.status = 'active' and recent.n = 3 and recent.all_nf and since.at is not null and since.at <= ${cutoff}::timestamptz`)) as unknown as {
    location_id: string; last_at: string | Date;
  }[];
  return new Map(rows.map((r) => [r.location_id, new Date(r.last_at)]));
}

/** The review sync of a backed-off location may run again once its newest settled sync is this old. */
export function notFoundBackoffElapsed(lastSettledAt: Date, now = new Date()): boolean {
  return now.getTime() - lastSettledAt.getTime() >= REVIEWS_CONFIG.notFoundBackoffHours * 3_600_000;
}
