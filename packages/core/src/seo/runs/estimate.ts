import { createHash } from "node:crypto";
import { SEO_PLANNER, SEO_PRICES, SEO_SERP, SEO_SITES } from "../../config/seo";
import { normalizeSeed } from "../keywords/estimate";

/** DataForSEO cost upper bound (USD, before markup) of one SERP view: one page per 10 results of depth. */
export function serpEstimateUsd(): number {
  return SEO_PRICES.serpLive.perPageUsd * Math.ceil(SEO_SERP.depth / SEO_PRICES.serpLive.resultsPerPage);
}

/** Upper bound of a list refresh: one Labs overview task returning every keyword, plus one Ads task for a city list. */
export function listEstimateUsd(p: { keywords: number; city: boolean }): number {
  return SEO_PRICES.labs.perTaskUsd + p.keywords * SEO_PRICES.labs.perRowUsd + (p.city ? SEO_PRICES.googleAdsLive.perTaskUsd : 0);
}

/** The city is only a label (Google is asked from the location's centre, or the country), so it is not part of the key: two labels never buy the same check twice. */
export function serpCacheKey(p: { workspaceId: string; keyword: string; countryIso: string; locationId: string | null; targetDomain: string | null }): string {
  return ["serp", p.workspaceId, normalizeSeed(p.keyword), p.countryIso.toUpperCase(), p.locationId ?? "", (p.targetDomain ?? "").toLowerCase()].join("|");
}

/** Built from the saved rows' ids, not the keyword text: removing and re-adding a keyword makes a new row, so it is never a free repeat of a run that left it without numbers. */
export function listCacheKey(p: { listId: string; rowIds: string[] }): string {
  return ["list", p.listId, [...new Set(p.rowIds)].sort().join(",")].join("|");
}

/** Upper bound of one domain check: three Labs tasks (overview, ranked keywords, top pages) returning at most 1 + 100 + 50 items. */
export function domainEstimateUsd(): number {
  return 3 * SEO_PRICES.labs.perTaskUsd + (1 + SEO_SITES.rankedKeywordsLimit + SEO_SITES.topPagesLimit) * SEO_PRICES.labs.perRowUsd;
}

/** One stored result per workspace, domain, country and language: another workspace never reuses it. */
export function domainCacheKey(p: { workspaceId: string; domain: string; countryIso: string; languageCode: string }): string {
  return ["domain", p.workspaceId, p.domain.toLowerCase(), p.countryIso.toUpperCase(), p.languageCode.toLowerCase()].join("|");
}

/** One Google Ads Live task whatever the number of keywords. */
export function plannerEstimateUsd(): number {
  return SEO_PRICES.googleAdsLive.perTaskUsd;
}

/** The keyword set is hashed (200 keywords can pass the btree entry limit of the cache index). Shared by the same workspace and location only. */
export function plannerCacheKey(p: { workspaceId: string; locationId: string; countryIso: string; languageCode: string; keywords: string[] }): string {
  const hash = createHash("sha256").update(JSON.stringify([...p.keywords].sort())).digest("hex");
  return ["planner", p.workspaceId, p.locationId, p.countryIso.toUpperCase(), p.languageCode.toLowerCase(), SEO_PLANNER.pattern, hash].join("|");
}
