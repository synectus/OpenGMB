import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { googleConnections, organizations, type accountBreakEmailKinds, type Db, type Tx } from "@opengmb/db";
import { orgIsActive } from "../account-state";
import { locationsNotFoundOpen, locationsNotFoundStreak } from "../reviews/not-found";

export type BreakKind = (typeof accountBreakEmailKinds)[number];

export type CurrentBreak =
  | {
      kind: "google_access_lost";
      orgId: string;
      orgName: string;
      /** The connection id. */
      subjectId: string;
      /** `access_lost_at`. */
      episodeAt: Date;
      googleEmail: string;
      activeLocations: number;
    }
  | {
      kind: "google_location_not_found";
      orgId: string;
      orgName: string;
      /** The location id. */
      subjectId: string;
      /** The first not-found failure after the last good sync. */
      episodeAt: Date;
      locationName: string;
      /** The location's connection email; null when the connection is gone. */
      googleEmail: string | null;
      streak: number;
    };

/**
 * FB1: every break that exists right now, for orgs that are neither suspended nor deleted. `orgIds` restricts the scan (tests
 * pass their own org so a run never reads the shared DB; production leaves it unset).
 */
export async function currentBreaks(db: Db | Tx, now: Date, opts: { orgIds?: string[] } = {}): Promise<CurrentBreak[]> {
  const scope = (col: typeof googleConnections.orgId) => (opts.orgIds ? inArray(col, opts.orgIds) : undefined);
  const lost = await db
    .select({
      id: googleConnections.id,
      orgId: googleConnections.orgId,
      orgName: organizations.name,
      email: googleConnections.googleAccountEmail,
      lostAt: googleConnections.accessLostAt,
      active: sql<number>`(select count(*)::int from locations l where l.connection_id = ${googleConnections.id} and l.org_id = ${googleConnections.orgId} and l.status = 'active')`,
    })
    .from(googleConnections)
    .innerJoin(organizations, eq(organizations.id, googleConnections.orgId))
    .where(and(isNotNull(googleConnections.accessLostAt), orgIsActive(googleConnections.orgId), scope(googleConnections.orgId)))
    .orderBy(googleConnections.orgId, googleConnections.id);

  // A lost connection with no active location has nothing to stop updating, so it is not a break yet; it is picked up
  // later if it gains a location while still lost.
  const out: CurrentBreak[] = lost.filter((r) => r.active > 0).map((r) => ({
    kind: "google_access_lost",
    orgId: r.orgId,
    orgName: r.orgName,
    subjectId: r.id,
    episodeAt: r.lostAt!,
    googleEmail: r.email,
    activeLocations: r.active,
  }));

  const streaks = (await locationsNotFoundStreak(db, { now })).filter((s) => !opts.orgIds || opts.orgIds.includes(s.orgId));
  if (streaks.length > 0) {
    const orgIds = [...new Set(streaks.map((s) => s.orgId))];
    const orgs = await db
      .select({ id: organizations.id, name: organizations.name })
      .from(organizations)
      .where(and(inArray(organizations.id, orgIds), orgIsActive(organizations.id)));
    const orgName = new Map(orgs.map((o) => [o.id, o.name]));
    const connIds = [...new Set(streaks.map((s) => s.connectionId).filter((c): c is string => !!c))];
    const emails = new Map(
      connIds.length
        ? (
            await db
              .select({ id: googleConnections.id, orgId: googleConnections.orgId, email: googleConnections.googleAccountEmail })
              .from(googleConnections)
              .where(and(inArray(googleConnections.id, connIds), inArray(googleConnections.orgId, orgIds)))
          ).map((c) => [`${c.orgId}:${c.id}`, c.email] as const)
        : [],
    );
    for (const s of streaks) {
      const name = orgName.get(s.orgId);
      if (name === undefined) continue; // suspended or deleted
      out.push({
        kind: "google_location_not_found",
        orgId: s.orgId,
        orgName: name,
        subjectId: s.locationId,
        episodeAt: s.since,
        locationName: s.name,
        googleEmail: s.connectionId ? (emails.get(`${s.orgId}:${s.connectionId}`) ?? null) : null,
        streak: s.streak,
      });
    }
  }
  return out;
}

export type BaselineBreak = { orgId: string; kind: BreakKind; subjectId: string; episodeAt: Date };

/**
 * FB1 baseline only: every break that already exists, whether or not it would be emailed today. Access lost: any connection with
 * `access_lost_at` set, in any org (suspended included) and with any number of locations. Not found: every active location with
 * an open not-found run (`locationsNotFoundOpen`), ignoring the 3-run and 6-hour thresholds. The episode values are the ones
 * `currentBreaks` computes, so later sweeps find these rows and stay silent.
 */
export async function baselineBreaks(db: Db | Tx, opts: { orgIds?: string[] } = {}): Promise<BaselineBreak[]> {
  const lost = await db
    .select({ id: googleConnections.id, orgId: googleConnections.orgId, lostAt: googleConnections.accessLostAt })
    .from(googleConnections)
    .where(and(isNotNull(googleConnections.accessLostAt), opts.orgIds ? inArray(googleConnections.orgId, opts.orgIds) : undefined));
  const open = await locationsNotFoundOpen(db, opts);
  return [
    ...lost.map((r) => ({ orgId: r.orgId, kind: "google_access_lost" as const, subjectId: r.id, episodeAt: r.lostAt! })),
    ...open.map((r) => ({ orgId: r.orgId, kind: "google_location_not_found" as const, subjectId: r.locationId, episodeAt: r.since })),
  ];
}
