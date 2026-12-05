import { categoryLabel } from "../../location-pages/pure";
import { snapshotFromJson } from "../../profile/fields";
import { cleanLabel, usableService } from "./cells";

export type PlannerSeeds = { services: string[]; categories: string[]; serviceAreas: string[] };

const unique = (xs: string[]) => {
  const seen = new Set<string>();
  return xs.filter((x) => {
    const k = x.toLowerCase();
    if (!x || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

const serviceName = (s: unknown): string => {
  const f = cleanLabel((s as { freeFormServiceItem?: { label?: { displayName?: string } } }).freeFormServiceItem?.label?.displayName ?? "");
  if (f) return f;
  const id = (s as { structuredServiceItem?: { serviceTypeId?: string } }).structuredServiceItem?.serviceTypeId;
  return id ? categoryLabel(id.replace(/^job_type_id:/, "")) : "";
};

/** What a location's newest Business Profile snapshot (`profile_snapshots.data`) offers as services, categories and service-area names. */
export function plannerSeeds(data: unknown): PlannerSeeds {
  const f = snapshotFromJson(data).fields;
  const cats = f.categories as { primaryCategory?: { name: string }; additionalCategories?: { name: string }[] } | null | undefined;
  const places = (f.serviceArea as { places?: { placeInfos?: { placeName: string }[] } } | null | undefined)?.places?.placeInfos ?? [];
  return {
    // A name outside 2 to 80 characters cannot be a service of the planner: it is not offered, so it cannot blank the default selection.
    services: unique(((f.serviceItems as unknown[] | null | undefined) ?? []).map(serviceName)).filter(usableService),
    categories: unique([cats?.primaryCategory?.name, ...(cats?.additionalCategories ?? []).map((c) => c.name)].filter((c): c is string => !!c).map(categoryLabel)).filter(usableService),
    serviceAreas: unique(places.map((p) => p.placeName.trim())),
  };
}
