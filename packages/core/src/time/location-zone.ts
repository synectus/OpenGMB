import { AU_STATE_TIME_ZONE, MULTI_ZONE_US_STATES, US_STATE_TIME_ZONE } from "../config/time-zones";
import { stateCode, zoneCountry, zoneForAddress } from "./zones";

/** TZ1: the zone a location's post times are read and shown in: its own, else the workspace's. */
export function effectiveZone(locationZone: string | null | undefined, workspaceZone: string): string {
  return locationZone || workspaceZone;
}

/** The ISO country of a Google storefrontAddress, or null. */
export function addressRegion(storefrontAddress: unknown): string | null {
  const r = (storefrontAddress as { regionCode?: unknown } | null | undefined)?.regionCode;
  return typeof r === "string" && r.trim() ? r.trim().toUpperCase() : null;
}

/**
 * The zone for a Google storefrontAddress ({ regionCode, administrativeArea }), or null when nothing is known or the
 * address is too coarse to decide. Each location takes its own address's zone, even where the client's zone was chosen by
 * hand, EXCEPT when the address is ambiguous and the client's zone is in the same country: a US state with two zones
 * (TX, TN, KY, ...), or a country (or US/AU state) where only the country's default zone could be applied. Then the
 * client's zone, which a person chose, applies (null). A client zone in another country, or one we cannot place, never
 * holds the address back.
 */
export function deriveLocationZone(storefrontAddress: unknown, workspace?: { timeZone: string; source: string }): string | null {
  const a = (storefrontAddress ?? {}) as { administrativeArea?: unknown };
  const region = addressRegion(storefrontAddress);
  const area = typeof a.administrativeArea === "string" ? stateCode(region, a.administrativeArea) : null;
  const zone = zoneForAddress(region, area);
  if (!zone || !region) return null;
  if (workspace?.source === "manual" && zoneCountry(workspace.timeZone) === region) {
    const stateMatch = (region === "US" && !!area && area in US_STATE_TIME_ZONE) || (region === "AU" && !!area && area in AU_STATE_TIME_ZONE);
    const ambiguous = !stateMatch || (region === "US" && !!area && MULTI_ZONE_US_STATES.includes(area));
    if (ambiguous) return null;
  }
  return zone;
}

/** The one zone all of these share, or null when they differ (or there are none). */
export function commonZone(zones: readonly string[]): string | null {
  const first = zones[0];
  return first !== undefined && zones.every((z) => z === first) ? first : null;
}
