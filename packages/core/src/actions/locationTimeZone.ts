import { eq } from "drizzle-orm";
import { z } from "zod";
import { locations, workspaces, type Tx } from "@opengmb/db";
import { loadLocation, type LocRow } from "../locationOps/access";
import { storedStorefrontAddress, workspaceZoneInfo } from "../locations/time-zone";
import { defineAction } from "../registry";
import { deriveLocationZone, effectiveZone } from "../time/location-zone";
import { isValidTimeZone } from "../time/zones";

const zoneOut = z.object({
  locationId: z.string(),
  /** The location's own zone, or null while none is known (the client's zone applies). */
  timeZone: z.string().nullable(),
  /** derived: from the address; manual: set by hand; null: none known. */
  timeZoneSource: z.enum(["derived", "manual"]).nullable(),
  /** The zone this location's post times are scheduled and shown in. */
  effectiveTimeZone: z.string(),
});

async function shape(tx: Tx, l: LocRow) {
  const [w] = await tx.select({ timeZone: workspaces.timeZone }).from(workspaces).where(eq(workspaces.id, l.workspaceId));
  return {
    locationId: l.id,
    timeZone: l.timeZone,
    timeZoneSource: l.timeZoneSource,
    effectiveTimeZone: effectiveZone(l.timeZone, w?.timeZone ?? "UTC"),
  };
}

export const locationsTimeZoneSet = defineAction({
  name: "locations.timeZone.set",
  description:
    "Set the time zone a location's posts are scheduled and shown in (IANA, such as Asia/Kolkata, America/Chicago or Australia/Perth). Use it only when the zone picked from the address is wrong. The zone is marked manual and is never replaced by the address, even when the address changes, until locations.timeZone.reset. Times already stored do not change; a post scheduled before the change keeps its instant. Does not write to Google. Needs workspace:manage (owner, admin).",
  input: z.object({ locationId: z.uuid(), timeZone: z.string().refine(isValidTimeZone, "Not a known IANA time zone") }),
  output: zoneOut,
  permission: "workspace:manage",
  kind: "write",
  async handler({ tx, actor, audit }, input) {
    const loc = await loadLocation(tx, actor, input.locationId, "workspace:manage");
    const [l] = await tx
      .update(locations)
      .set({ timeZone: input.timeZone, timeZoneSource: "manual" })
      .where(eq(locations.id, loc.id))
      .returning();
    await audit({
      action: "location.time_zone_set_manual",
      entityType: "location",
      entityId: loc.id,
      before: { timeZone: loc.timeZone, source: loc.timeZoneSource },
      after: { timeZone: input.timeZone, source: "manual" },
    });
    return shape(tx, l!);
  },
});

export const locationsTimeZoneReset = defineAction({
  name: "locations.timeZone.reset",
  description:
    "Go back to the time zone picked from the location's address: removes a hand-set zone and takes the zone from the address as last read from Google (or none, so the client's zone applies, until the next nightly read). Does nothing when the zone is not manual. Does not write to Google. Needs workspace:manage (owner, admin).",
  input: z.object({ locationId: z.uuid() }),
  output: zoneOut,
  permission: "workspace:manage",
  kind: "write",
  async handler({ tx, actor, audit }, input) {
    const loc = await loadLocation(tx, actor, input.locationId, "workspace:manage");
    if (loc.timeZoneSource !== "manual") {
      await audit({ action: "location.time_zone_reset_unchanged", entityType: "location", entityId: loc.id, before: { source: loc.timeZoneSource }, after: { source: loc.timeZoneSource } });
      return shape(tx, loc);
    }
    const zone = deriveLocationZone(await storedStorefrontAddress(tx, loc.id), await workspaceZoneInfo(tx, loc.workspaceId));
    const [l] = await tx
      .update(locations)
      .set({ timeZone: zone, timeZoneSource: zone ? "derived" : null })
      .where(eq(locations.id, loc.id))
      .returning();
    await audit({
      action: "location.time_zone_reset",
      entityType: "location",
      entityId: loc.id,
      before: { timeZone: loc.timeZone, source: "manual" },
      after: { timeZone: zone, source: zone ? "derived" : null },
    });
    return shape(tx, l!);
  },
});
