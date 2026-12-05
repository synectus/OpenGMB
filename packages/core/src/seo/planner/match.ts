import { and, eq, inArray, or, sql } from "drizzle-orm";
import { dfsGeoLocations, type Db } from "@opengmb/db";
import { SEO_KEYWORDS } from "../../config/seo";
import { assertCountry, ensureRegistry, keywordTransportFor } from "../keywords/cities";
import { fixtureGeoRows } from "../keywords/fixtures";
import type { KeywordTransport } from "../keywords/transport";

export type ServiceAreaMatch = { placeName: string; match: string | null; candidates: string[] };

const segments = (s: string) => s.split(",").map((x) => x.trim().toLowerCase());
const firstSegment = (s: string) => segments(s)[0] ?? "";

const REGION_CODES: Record<string, Record<string, string>> = {
  US: Object.fromEntries(
    "AL Alabama,AK Alaska,AZ Arizona,AR Arkansas,CA California,CO Colorado,CT Connecticut,DE Delaware,DC District of Columbia,FL Florida,GA Georgia,HI Hawaii,ID Idaho,IL Illinois,IN Indiana,IA Iowa,KS Kansas,KY Kentucky,LA Louisiana,ME Maine,MD Maryland,MA Massachusetts,MI Michigan,MN Minnesota,MS Mississippi,MO Missouri,MT Montana,NE Nebraska,NV Nevada,NH New Hampshire,NJ New Jersey,NM New Mexico,NY New York,NC North Carolina,ND North Dakota,OH Ohio,OK Oklahoma,OR Oregon,PA Pennsylvania,RI Rhode Island,SC South Carolina,SD South Dakota,TN Tennessee,TX Texas,UT Utah,VT Vermont,VA Virginia,WA Washington,WV West Virginia,WI Wisconsin,WY Wyoming"
      .split(",")
      .map((x) => [x.slice(0, 2).toLowerCase(), x.slice(3).toLowerCase()]),
  ),
  CA: { ab: "alberta", bc: "british columbia", mb: "manitoba", nb: "new brunswick", nl: "newfoundland and labrador", ns: "nova scotia", nt: "northwest territories", nu: "nunavut", on: "ontario", pe: "prince edward island", qc: "quebec", sk: "saskatchewan", yt: "yukon" },
  AU: { nsw: "new south wales", vic: "victoria", qld: "queensland", wa: "western australia", sa: "south australia", tas: "tasmania", act: "australian capital territory", nt: "northern territory" },
};
const COUNTRY_WORDS = new Set(["usa", "us", "united states", "united states of america", "uk", "united kingdom", "great britain", "canada", "australia", "india", "new zealand", "uae", "united arab emirates"]);

/** The region of a service-area name ("Hollywood, CA, USA" gives "ca"), or null when it only names a country. */
function areaRegion(name: string): string | null {
  const segs = segments(name);
  const r = segs[1];
  if (!r || (segs.length === 2 && COUNTRY_WORDS.has(r))) return null;
  return r;
}
const regionMatches = (iso: string, areaRegionName: string, geotarget: string): boolean => {
  const geo = segments(geotarget)[1] ?? "";
  return geo === areaRegionName || REGION_CODES[iso]?.[areaRegionName] === geo;
};

/**
 * Match service-area names ("Austin, TX, USA") to the country's city geotargets by their first comma segment.
 * When the name carries a region ("TX"), only a geotarget in that region can match; a name whose region matches none is ambiguous.
 * Matched when exactly one geotarget has that segment, or when several do and exactly one is of type City. Never a guess:
 * otherwise `match` is null and `candidates` lists the geotargets with that segment. One registry read for all names.
 * The city list is refreshed from DataForSEO when older than 30 days; if that fails, the stored rows are used (none means no match).
 */
export async function matchServiceAreas(
  db: Db,
  p: { countryIso: string; names: string[]; orgId?: string; now?: Date; transport?: KeywordTransport },
): Promise<ServiceAreaMatch[]> {
  const iso = assertCountry(p.countryIso);
  const wanted = [...new Set(p.names.map(firstSegment).filter((n) => n.length >= 2))];
  let rows: { locationName: string; locationType: string }[] = [];
  if (wanted.length > 0) {
    let transport: KeywordTransport | null = null;
    try {
      transport = p.transport ?? (await keywordTransportFor(db, p.orgId));
    } catch (e) {
      console.error("[seo-planner] city list refresh skipped:", iso, e instanceof Error ? e.name : "error");
    }
    if (transport?.fixture) {
      rows = fixtureGeoRows(iso)
        .filter((r) => (SEO_KEYWORDS.cityTypes as readonly string[]).includes(r.location_type) && wanted.includes(firstSegment(r.location_name)))
        .map((r) => ({ locationName: r.location_name, locationType: r.location_type }));
    } else {
      // A provider outage or a bad own key must not break the page: carry on with the stored rows.
      if (transport) {
        try {
          await ensureRegistry(db, iso, p.now ?? new Date(), transport);
        } catch (e) {
          console.error("[seo-planner] city list refresh failed:", iso, e instanceof Error ? e.name : "error");
        }
      }
      rows = await db
        .select({ locationName: dfsGeoLocations.locationName, locationType: dfsGeoLocations.locationType })
        .from(dfsGeoLocations)
        .where(
          and(
            eq(dfsGeoLocations.countryIso, iso),
            inArray(dfsGeoLocations.locationType, [...SEO_KEYWORDS.cityTypes]),
            or(...wanted.map((w) => sql`lower(split_part(${dfsGeoLocations.locationName}, ',', 1)) = ${w}`)),
          ),
        );
    }
  }
  return p.names.map((placeName) => {
    const seg = firstSegment(placeName);
    const named = rows.filter((r) => firstSegment(r.locationName) === seg);
    const region = areaRegion(placeName);
    const inRegion = region ? named.filter((r) => regionMatches(iso, region, r.locationName)) : named;
    // A region that fits none of the same-named cities is never matched across: list them all as candidates.
    const same = region && inRegion.length === 0 ? [] : inRegion;
    const cities = same.filter((r) => r.locationType === "City");
    const hit = same.length === 1 ? same[0]! : cities.length === 1 ? cities[0]! : null;
    return { placeName, match: hit ? hit.locationName : null, candidates: hit ? [] : (same.length ? same : named).map((r) => r.locationName).slice(0, 5) };
  });
}
