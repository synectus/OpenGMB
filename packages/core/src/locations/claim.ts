import { and, eq, inArray, isNull } from "drizzle-orm";
import { googleConnections, memberships, notifications, type Db, type Tx } from "@opengmb/db";
import { deletedOrgIds } from "../account-state";
import { LOCATION_CLAIM } from "../config/location-claim";

/**
 * FX6: may a Google location that is ACTIVE in another organization be moved to the importer? (One active row per
 * Google location across all organizations is the rule; the partial unique index
 * `locations_google_location_id_active_unique` enforces it.)
 *
 * - `stale`: the other copy has been without a working Google connection for at least `LOCATION_CLAIM.staleAfterDays`
 *   (its connection was removed and not relinked, `locations.connection_lost_at`, or Google access was reported lost,
 *   `google_connections.access_lost_at`), or the other organization is DELETED. A shorter gap, a single bad refresh and a
 *   suspension never count: the account that holds the location can still put things right, and a suspension is lifted by
 *   support.
 * - `yours`: the importer is an org-wide OWNER of both organizations (same person, two accounts). A manager, a
 *   co-manager on Google or a client role in the other organization never qualifies.
 * - `google` (FX13b, owner decision 2026-12-05): the other copy is healthy and belongs to someone else, but the importer's own
 *   connected Google account has access to the location right now. That access is the proof of the right to manage it, so
 *   importing moves it here and the other account is told.
 *
 * - null: healthy, someone else's, and Google access is not proof on this server (mock or sample Google: its fixtures list the
 *   same locations for every connection, so a listing proves nothing). Never moved.
 *
 * The caller has already looked the location up in the importer's own live listing. Nothing here reveals who the other
 * organization is.
 */
export type ClaimState = "stale" | "yours" | "google";

let proofOverride: boolean | null = null;
/** Test hook: force whether a Google listing counts as proof of access (null restores the rule: only outside mock mode). */
export function setGoogleAccessProof(v: boolean | null): void {
  proofOverride = v;
}
/** A listing is proof only when it came from the real Google: the mock client answers every connection with the same fixtures. */
export const googleAccessIsProof = (): boolean => proofOverride ?? (process.env.GOOGLE_BUSINESS_API_MODE?.trim() || "mock") !== "mock";

export type ClaimCandidate = { orgId: string; connectionId: string | null; connectionLostAt: Date | null };

/** The claim state of each candidate, in order. A fixed number of queries however many candidates there are. */
export async function claimStatesFor(
  db: Db | Tx,
  importerUserId: string,
  importerOrgId: string,
  others: ClaimCandidate[],
  now: Date = new Date(),
): Promise<(ClaimState | null)[]> {
  if (others.length === 0) return [];
  const cutoff = new Date(now.getTime() - LOCATION_CLAIM.staleAfterDays * 24 * 60 * 60 * 1000);
  const orgIds = [...new Set(others.map((o) => o.orgId))];
  const connectionIds = [...new Set(others.flatMap((o) => (o.connectionId ? [o.connectionId] : [])))];

  const accessLostAt = new Map<string, Date | null>();
  if (connectionIds.length > 0) {
    const conns = await db
      .select({ id: googleConnections.id, orgId: googleConnections.orgId, accessLostAt: googleConnections.accessLostAt })
      .from(googleConnections)
      .where(inArray(googleConnections.id, connectionIds));
    for (const c of conns) accessLostAt.set(`${c.orgId}:${c.id}`, c.accessLostAt);
  }
  const deleted = await deletedOrgIds(db, orgIds);
  const owned = new Set(
    (
      await db
        .select({ orgId: memberships.orgId })
        .from(memberships)
        .where(
          and(
            inArray(memberships.orgId, [...orgIds, importerOrgId]),
            eq(memberships.userId, importerUserId),
            eq(memberships.role, "owner"),
            isNull(memberships.workspaceId),
          ),
        )
    ).map((m) => m.orgId),
  );

  const proof = googleAccessIsProof();
  return others.map((o): ClaimState | null => {
    if (deleted.has(o.orgId)) return "stale";
    const lostSince = o.connectionId ? accessLostAt.get(`${o.orgId}:${o.connectionId}`) : o.connectionLostAt;
    if (lostSince && lostSince <= cutoff) return "stale";
    return owned.has(o.orgId) && owned.has(importerOrgId) ? "yours" : proof ? "google" : null;
  });
}

export async function claimStateFor(
  db: Db | Tx,
  importerUserId: string,
  importerOrgId: string,
  other: ClaimCandidate,
  now?: Date,
): Promise<ClaimState | null> {
  return (await claimStatesFor(db, importerUserId, importerOrgId, [other], now))[0]!;
}

export const LOCATION_MOVED_KIND = "location.moved";

/**
 * Tell the organization that lost a location, in its own owners' and admins' in-app notifications. Plain words, its own
 * location's name, and nothing about who took it or from which account: the importer is a stranger to it.
 * - stale: the Google connection had been lost for more than the claim window; or the account was deleted.
 * - yours: the person who moved it hears "You moved X..."; the account's other owners and admins hear that an owner of this
 *   account moved it, without being told which of them (or to where).
 */
export async function notifyLocationMoved(
  tx: Tx,
  o: {
    orgId: string;
    locationId: string;
    locationName: string;
    claim: ClaimState;
    at: Date;
    /** The person who moved it (the `yours` case). */
    actorUserId?: string;
    /** The old account is deleted: the stale reason is that, not a lost connection. */
    orgDeleted?: boolean;
  },
): Promise<void> {
  const recipients = await tx
    .select({ userId: memberships.userId })
    .from(memberships)
    .where(and(eq(memberships.orgId, o.orgId), inArray(memberships.role, ["owner", "admin"])));
  if (recipients.length === 0) return;
  const staleTitle = o.orgDeleted
    ? `${o.locationName} was moved to another OpenGMB account because this account was deleted`
    : `${o.locationName} was moved to another OpenGMB account because your Google connection had been lost for more than ${LOCATION_CLAIM.staleAfterDays} days`;
  const googleTitle = `${o.locationName} was moved to another OpenGMB account whose Google account manages it. Nothing changed on Google.`;
  const titleFor = (userId: string) =>
    o.claim === "google"
      ? googleTitle
      : o.claim !== "yours"
      ? staleTitle
      : userId === o.actorUserId
        ? `You moved ${o.locationName} to your other OpenGMB account`
        : `${o.locationName} was moved to another OpenGMB account by an owner of this account`;
  await tx
    .insert(notifications)
    .values(
      [...new Set(recipients.map((r) => r.userId))].map((userId) => ({
        orgId: o.orgId,
        userId,
        kind: LOCATION_MOVED_KIND,
        title: titleFor(userId),
        link: `/locations/${o.locationId}`,
        sourceType: "location",
        sourceId: `${o.locationId}:moved:${o.at.toISOString()}`,
      })),
    )
    .onConflictDoNothing({ target: [notifications.userId, notifications.sourceType, notifications.sourceId] });
}
