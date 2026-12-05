import { SEO_PLANNER } from "../../config/seo";
import { CoreError } from "../../errors";
import { normalizeSeed } from "../keywords/estimate";
import type { AdsItem } from "../keywords/fixtures";
import { isAdsKeyword } from "../keywords/ads-keyword";

export type PlannerCell = {
  /** The label as shown. */
  service: string;
  /** Geotarget name. */
  city: string;
  /** "{service} {city plain name}", normalised. */
  keyword: string;
  /** False: failed the Google Ads keyword check, shown "Not checked" and never sent. */
  sent: boolean;
  /** Monthly searches in the country for `keyword`. */
  volume: number | null;
  cpc: number | null;
  competition: "LOW" | "MEDIUM" | "HIGH" | null;
  /** monthly_searches, oldest first, at most 12. */
  trend: number[];
};
/** seo_runs.result for kind planner. Written at insert without values; the job fills volume, cpc, competition and trend. */
export type PlannerResult = {
  services: string[];
  cities: string[];
  /** The sent keywords, de-duplicated, sorted (what the cache key hashes). */
  keywords: string[];
  cells: PlannerCell[];
};

/** A typed or profile name with invisible characters (zero-width, bidi marks, soft hyphen, BOM: category Cf) removed, other control and space characters turned into one space. */
export const cleanLabel = (s: string): string => s.replace(/\p{Cf}/gu, "").replace(/[\s\p{Cc}]+/gu, " ").trim();

/** A plus sign is sent as a space: DataForSEO returns the keyword with the plus decoded, so what is sent is what comes back. */
const sendable = (s: string) => normalizeSeed(s.replace(/\+/g, " "));

/**
 * The key a keyword is matched and de-duplicated on, the same on the sent side and the answer side. DataForSEO says periods, minus and
 * plus signs "will be ignored in most cases" (https://dataforseo.com/help-center/using-symbols-in-keywords-when-setting-a-google-ads-task, read 2026-11-18),
 * so "st. louis" and "st louis", "winston-salem" and "winston salem" are one key. A period is a separator, not removed: "1.5 ton" and "15 ton" stay different.
 */
export const adsKey = (s: string): string => normalizeSeed(s.replace(/[.+-]/g, " "));

/** "Round Rock,Texas,United States" gives "round rock". Only this goes into a keyword. */
export const cityPlainName = (geotarget: string): string => sendable(geotarget.split(",")[0] ?? "");

/** True when `service` can be a service name (2 to 80 characters after cleaning). */
export const usableService = (raw: string): boolean => {
  const n = cleanLabel(raw).length;
  return n >= SEO_PLANNER.serviceMinChars && n <= SEO_PLANNER.serviceMaxChars;
};

/**
 * "{service} {city}", or the service alone when it already IS the city or ENDS with it ("plumber austin" in Austin). A city name elsewhere in the
 * service ("mobile mechanic" in Mobile, "new york pizza" in York) is a different phrase, so the city is still appended.
 */
function buildKeyword(service: string, city: string): string {
  const svc = sendable(service);
  const sk = adsKey(svc);
  const ck = adsKey(city);
  return sk === ck || sk.endsWith(` ${ck}`) ? svc : normalizeSeed(`${svc} ${city}`);
}

export function plannerSelection(input: { services: string[]; cities: string[] }): PlannerResult {
  const services: string[] = [];
  const seenS = new Set<string>();
  for (const raw of input.services) {
    const label = cleanLabel(raw);
    if (label.length < SEO_PLANNER.serviceMinChars || label.length > SEO_PLANNER.serviceMaxChars) {
      throw new CoreError("INVALID_INPUT", `A service name needs ${SEO_PLANNER.serviceMinChars} to ${SEO_PLANNER.serviceMaxChars} characters`);
    }
    const k = normalizeSeed(label);
    if (!seenS.has(k)) {
      seenS.add(k);
      services.push(label);
    }
  }
  const cities: string[] = [];
  const seenC = new Set<string>();
  // Two cities with the same plain name (Springfield, Illinois and Springfield, Missouri) are one keyword: the first is kept.
  for (const raw of input.cities) {
    const name = raw.trim();
    const k = adsKey(cityPlainName(name));
    if (name && !seenC.has(k)) {
      seenC.add(k);
      cities.push(name);
    }
  }
  if (services.length < 1 || services.length > SEO_PLANNER.maxServices) throw new CoreError("INVALID_INPUT", `Pick 1 to ${SEO_PLANNER.maxServices} services`);
  if (cities.length < 1 || cities.length > SEO_PLANNER.maxCities) throw new CoreError("INVALID_INPUT", `Pick 1 to ${SEO_PLANNER.maxCities} cities`);
  const cells: PlannerCell[] = [];
  // Cells whose keywords match on adsKey are ONE keyword. The spelling sent and shown is the smallest in plain string order,
  // so the same selection in another order sends the same keyword (and hits the same cache entry).
  const built = services.flatMap((service) => cities.map((city) => ({ service, city, keyword: buildKeyword(service, cityPlainName(city)) })));
  const smallest = new Map<string, string>();
  for (const b of built) {
    const k = adsKey(b.keyword);
    if (isAdsKeyword(b.keyword) && (smallest.get(k) === undefined || b.keyword < smallest.get(k)!)) smallest.set(k, b.keyword);
  }
  for (const b of built) {
    const sent = isAdsKeyword(b.keyword);
    cells.push({ service: b.service, city: b.city, keyword: sent ? smallest.get(adsKey(b.keyword))! : b.keyword, sent, volume: null, cpc: null, competition: null, trend: [] });
  }
  const keywords = [...new Set(cells.filter((c) => c.sent).map((c) => c.keyword))].sort();
  if (keywords.length === 0) throw new CoreError("INVALID_INPUT", "Google does not accept any of these phrases: they are too long or have a symbol. Edit the service names.");
  return { services, cities, keywords, cells };
}

/**
 * A stored result reopened for a request that has the same sent keywords but more services or cities (their cells failed the
 * pre-send check, or spell a keyword differently): the requested rows and columns, with the stored numbers where the keyword was sent.
 */
export function reflectRequest(stored: PlannerResult, requested: PlannerResult): PlannerResult {
  const byKeyword = new Map(stored.cells.filter((c) => c.sent).map((c) => [adsKey(c.keyword), c]));
  const cells = requested.cells.map((c) => {
    const old = c.sent ? byKeyword.get(adsKey(c.keyword)) : undefined;
    return old ? { ...c, volume: old.volume, cpc: old.cpc, competition: old.competition, trend: old.trend } : c;
  });
  return { services: requested.services, cities: requested.cities, keywords: stored.keywords, cells };
}

const COMPETITION = new Set(["LOW", "MEDIUM", "HIGH"]);

/** Put the Google Ads answers into the cells. An unanswered keyword is null, never 0. */
export function fillCells(cells: PlannerCell[], items: AdsItem[]): PlannerCell[] {
  const byKeyword = new Map<string, AdsItem>();
  for (const i of items) if (!byKeyword.has(adsKey(i.keyword))) byKeyword.set(adsKey(i.keyword), i);
  return cells.map((c) => {
    const item = c.sent ? byKeyword.get(adsKey(c.keyword)) : undefined;
    if (!item) return { ...c, volume: null, cpc: null, competition: null, trend: [] };
    const trend = [...(item.monthly_searches ?? [])]
      .sort((a, b) => a.year - b.year || a.month - b.month)
      .slice(-12)
      .filter((m) => typeof m.search_volume === "number")
      .map((m) => m.search_volume);
    const comp = item.competition?.toUpperCase() ?? "";
    return { ...c, volume: item.search_volume ?? null, cpc: item.cpc ?? null, competition: COMPETITION.has(comp) ? (comp as PlannerCell["competition"]) : null, trend };
  });
}
