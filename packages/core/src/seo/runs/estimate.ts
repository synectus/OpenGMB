import { createHash } from "node:crypto";
import { SEO_COMPETITORS, SEO_PLANNER, SEO_PRICES, SEO_SERP, SEO_SITES } from "../../config/seo";
import { SERP_PARSER_VERSION } from "../../geogrid/drivers/google-redirect";
import { normalizeSeed } from "../keywords/estimate";

/** Pages one Live results check is priced at: one per 10 results of depth, plus the page resolve_poisoned_results adds (FX4). */
export const serpLivePages = (depth: number) => Math.ceil(depth / SEO_PRICES.serpLive.resultsPerPage) + SEO_PRICES.serpLive.poisonedExtraPages;

/** DataForSEO cost upper bound (USD, before markup) of one SERP view: serpLivePages pages. */
export function serpEstimateUsd(): number {
  return SEO_PRICES.serpLive.perPageUsd * serpLivePages(SEO_SERP.depth);
}

/** Upper bound of a list refresh: one Labs overview task returning every keyword, plus one Ads task for a city list. */
export function listEstimateUsd(p: { keywords: number; city: boolean }): number {
  return SEO_PRICES.labs.perTaskUsd + p.keywords * SEO_PRICES.labs.perRowUsd + (p.city ? SEO_PRICES.googleAdsLive.perTaskUsd : 0);
}

/** The city is only a label (Google is asked from the location's centre, or the country), so it is not part of the key: two labels never buy the same check twice. */
export function serpCacheKey(p: { workspaceId: string; keyword: string; countryIso: string; locationId: string | null; targetDomain: string | null }): string {
  return ["serp", `v${SERP_PARSER_VERSION}`, p.workspaceId, normalizeSeed(p.keyword), p.countryIso.toUpperCase(), p.locationId ?? "", (p.targetDomain ?? "").toLowerCase()].join("|");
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

/** Upper bound of one suggestions call: one Labs task returning at most suggestions + 1 items (the site itself comes back too). */
export function suggestEstimateUsd(): number {
  return SEO_PRICES.labs.perTaskUsd + (SEO_COMPETITORS.suggestions + 1) * SEO_PRICES.labs.perRowUsd;
}

/** Upper bound of one gap check: two Labs tasks per competitor, each returning at most gapRowsPerCall items. */
export function gapEstimateUsd(competitors: number): number {
  return 2 * competitors * SEO_PRICES.labs.perTaskUsd + 2 * competitors * SEO_COMPETITORS.gapRowsPerCall * SEO_PRICES.labs.perRowUsd;
}

export function suggestCacheKey(p: { workspaceId: string; domain: string; countryIso: string; languageCode: string }): string {
  return ["competitors", p.workspaceId, p.domain.toLowerCase(), p.countryIso.toUpperCase(), p.languageCode.toLowerCase()].join("|");
}

/** The competitor set is part of the key, sorted and de-duplicated, so the same set in any order finds the same stored result. `top10` is the provider filter that would change the request. */
export function gapCacheKey(p: { workspaceId: string; domain: string; countryIso: string; languageCode: string; competitors: string[] }): string {
  const set = [...new Set(p.competitors.map((c) => c.trim().toLowerCase()))].sort();
  return ["gap", p.workspaceId, p.domain.toLowerCase(), p.countryIso.toUpperCase(), p.languageCode.toLowerCase(), set.join(","), `top${SEO_COMPETITORS.competitorTop}`].join("|");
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
