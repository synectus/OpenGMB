import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { locations, profileSnapshots, workspaces, type Db, type Tx } from "@opengmb/db";
import { writeAudit } from "../audit";
import { addressRegion, commonZone, deriveLocationZone, effectiveZone } from "../time/location-zone";

type Row = { id: string; orgId: string; workspaceId: string; timeZone: string | null; timeZoneSource: "derived" | "manual" | null };

/** The client's zone and where it came from: a zone chosen by hand outranks the (coarse) address. */
export async function workspaceZoneInfo(db: Db | Tx, workspaceId: string): Promise<{ timeZone: string; source: string }> {
  const [w] = await db.select({ timeZone: workspaces.timeZone, source: workspaces.timeZoneSource }).from(workspaces).where(eq(workspaces.id, workspaceId));
  return w ?? { timeZone: "UTC", source: "default" };
}

/**
 * TZ1: keep a location's zone in step with its storefront address. A manual zone is never replaced. An address
 * with no country leaves the stored zone as it is (the read gave nothing); an address the client's hand-set zone
 * outranks (see deriveLocationZone) clears a zone derived earlier, so the client's zone applies. Called at import and by
 * the nightly profile read, so a location with no zone yet gets one on the next read: that is the backfill, and it is
 * safe to run again.
 */
export async function refreshLocationTimeZone(tx: Tx, loc: Row, storefrontAddress: unknown): Promise<"set" | "unchanged" | "kept_manual" | "unknown"> {
  if (loc.timeZoneSource === "manual") return "kept_manual";
  if (!addressRegion(storefrontAddress)) return "unknown";
  const zone = deriveLocationZone(storefrontAddress, await workspaceZoneInfo(tx, loc.workspaceId));
  if (!zone && loc.timeZoneSource !== "derived") return "unknown";
  if (loc.timeZone === zone && (zone === null || loc.timeZoneSource === "derived")) return "unchanged";
  const [done] = await tx
    .update(locations)
    .set({ timeZone: zone, timeZoneSource: zone ? "derived" : null })
    // A manual zone saved while this read ran must survive.
    .where(and(eq(locations.id, loc.id), eq(locations.orgId, loc.orgId), sql`${locations.timeZoneSource} is distinct from 'manual'`))
    .returning({ id: locations.id });
  if (!done) return "kept_manual";
  await writeAudit(tx, {
    orgId: loc.orgId,
    actorUserId: null,
    actorType: "system",
    surface: "worker",
    action: "location.time_zone_derived",
    entityType: "location",
    entityId: loc.id,
    before: { timeZone: loc.timeZone, source: loc.timeZoneSource },
    after: { timeZone: zone, source: zone ? "derived" : null },
  });
  return "set";
}

/**
 * After a client's zone is set by hand, a location's derived zone is worked out again from its last stored address under
 * the same rule as the nightly read (see deriveLocationZone): a zone that no longer applies is cleared, one that now
 * applies (a zone cleared earlier) is set. A location with no stored address, and a manual zone, are left alone.
 */
export async function reconcileDerivedZones(tx: Tx, workspaceId: string): Promise<number> {
  const ws = await workspaceZoneInfo(tx, workspaceId);
  const rows = await tx
    .select({ id: locations.id, orgId: locations.orgId, timeZone: locations.timeZone, source: locations.timeZoneSource })
    .from(locations)
    .where(and(eq(locations.workspaceId, workspaceId), sql`${locations.timeZoneSource} is distinct from 'manual'`));
  // Update every location first and write the audit rows last: the audit writer takes the audit chain's lock, and holding it
  // while later location rows are updated could deadlock with the nightly read, which updates a location and then audits.
  const audits: Parameters<typeof writeAudit>[1][] = [];
  for (const r of rows) {
    const address = await storedStorefrontAddress(tx, r.id);
    if (!addressRegion(address)) continue;
    const zone = deriveLocationZone(address, ws);
    if (zone === r.timeZone) continue;
    const [done] = await tx
      .update(locations)
      .set({ timeZone: zone, timeZoneSource: zone ? "derived" : null })
      // A manual zone saved since the select must survive.
      .where(and(eq(locations.id, r.id), sql`${locations.timeZoneSource} is distinct from 'manual'`))
      .returning({ id: locations.id });
    if (!done) continue;
    audits.push({
      orgId: r.orgId,
      actorUserId: null,
      actorType: "system",
      surface: "worker",
      action: "location.time_zone_derived",
      entityType: "location",
      entityId: r.id,
      before: { timeZone: r.timeZone, source: r.source },
      after: { timeZone: zone, source: zone ? "derived" : null, because: "workspace_zone_set_by_hand" },
    });
  }
  for (const a of audits) await writeAudit(tx, a);
  return audits.length;
}

/** The storefront address of the newest stored profile read of a location, or null (none yet). */
export async function storedStorefrontAddress(db: Db | Tx, locationId: string): Promise<unknown> {
  const [s] = await db
    .select({ data: profileSnapshots.data })
    .from(profileSnapshots)
    .where(eq(profileSnapshots.locationId, locationId))
    .orderBy(desc(profileSnapshots.takenAt), desc(profileSnapshots.id))
    .limit(1);
  return (s?.data as { fields?: { storefrontAddress?: unknown } } | undefined)?.fields?.storefrontAddress ?? null;
}

/** The zone each location's post times are read in: its own, else its workspace's. */
export async function locationEffectiveZones(db: Db | Tx, locationIds: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (locationIds.length === 0) return out;
  const rows = await db
    .select({ id: locations.id, zone: locations.timeZone, workspaceZone: workspaces.timeZone })
    .from(locations)
    .innerJoin(workspaces, eq(workspaces.id, locations.workspaceId))
    .where(inArray(locations.id, [...new Set(locationIds)]));
  for (const r of rows) out.set(r.id, effectiveZone(r.zone, r.workspaceZone));
  return out;
}

/**
 * The zone a post's times are read in: the zone its locations share, else the workspace's (a post made
 * for locations in several zones keeps its one instant; the compose screen makes one post per zone).
 */
export async function postEffectiveZone(db: Db | Tx, workspaceId: string, locationIds: readonly string[]): Promise<string> {
  const zones = await locationEffectiveZones(db, locationIds);
  const shared = commonZone([...zones.values()]);
  if (shared) return shared;
  const [w] = await db.select({ timeZone: workspaces.timeZone }).from(workspaces).where(eq(workspaces.id, workspaceId));
  return w?.timeZone ?? "UTC";
}
