import { describe, expect, it } from "vitest";
import { SEO_COMPETITORS, SEO_PRICES, SEO_SERP, SEO_SITES } from "../../config/seo";
import { chargeShownUsd } from "../money";
import { SERP_PARSER_VERSION } from "../../geogrid/drivers/google-redirect";
import { gapCacheKey, gapEstimateUsd, suggestCacheKey, suggestEstimateUsd, domainCacheKey, domainEstimateUsd, listCacheKey, listEstimateUsd, plannerCacheKey, plannerEstimateUsd, serpCacheKey, serpEstimateUsd, serpLivePages } from "./estimate";

describe("SEO2 estimates", () => {
  it("SERP (FX4): one page per 10 results of depth plus the page resolve_poisoned_results adds; $0.002 x 2 = $0.004", () => {
    expect(serpLivePages(SEO_SERP.depth)).toBe(Math.ceil(SEO_SERP.depth / 10) + SEO_PRICES.serpLive.poisonedExtraPages);
    expect(serpEstimateUsd()).toBeCloseTo(SEO_PRICES.serpLive.perPageUsd * serpLivePages(SEO_SERP.depth), 8);
    expect(serpEstimateUsd()).toBeCloseTo(0.004, 8);
    expect(SEO_PRICES.serpLive.poisonedSourceUrl).toMatch(/^https:\/\/docs\.dataforseo\.com\//);
    expect(SEO_PRICES.serpLive.verifiedOn).toBe("2026-11-22");
  });
  it("serpLive carries a source URL and a verified-on date", () => {
    expect(SEO_PRICES.serpLive.sourceUrl).toMatch(/^https:\/\/dataforseo\.com\/pricing\//);
    expect(SEO_PRICES.serpLive.verifiedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
  it("list refresh: one Labs task plus the returned items, plus one Ads task for a city", () => {
    const labs = SEO_PRICES.labs;
    const national = listEstimateUsd({ keywords: 100, city: false });
    expect(national).toBeCloseTo(labs.perTaskUsd + 100 * labs.perRowUsd, 6);
    expect(listEstimateUsd({ keywords: 100, city: true })).toBeCloseTo(national + SEO_PRICES.googleAdsLive.perTaskUsd, 6);
  });
  it("list cache key is built from saved row ids: ignores order, changes when a row is added", () => {
    const a = listCacheKey({ listId: "l", rowIds: ["b", "a"] });
    expect(a).toBe(listCacheKey({ listId: "l", rowIds: ["a", "b"] }));
    expect(a).not.toBe(listCacheKey({ listId: "l", rowIds: ["a", "b", "c"] }));
  });
  it("SERP cache key normalizes the keyword and includes the market and target domain", () => {
    const base = { workspaceId: "w", keyword: " Plumber  Austin ", countryIso: "us", locationId: null, targetDomain: "x.com" };
    const k = serpCacheKey(base);
    expect(k).toBe(serpCacheKey({ ...base, keyword: "plumber austin", countryIso: "US" }));
    expect(k).not.toBe(serpCacheKey({ ...base, locationId: "loc-1" }));
    expect(k).not.toBe(serpCacheKey({ ...base, targetDomain: "y.com" }));
    expect(k).toContain(`|v${SERP_PARSER_VERSION}|`); // FX3: results parsed by an older parser are never a cache hit
  });
  it("domain check: three Labs tasks plus 1 + ranked + pages items, all from config", () => {
    const labs = SEO_PRICES.labs;
    expect(domainEstimateUsd()).toBeCloseTo(3 * labs.perTaskUsd + (1 + SEO_SITES.rankedKeywordsLimit + SEO_SITES.topPagesLimit) * labs.perRowUsd, 8);
    console.log(`domain estimate provider ${domainEstimateUsd()} shown ${chargeShownUsd(domainEstimateUsd(), 28)}`);
  });
  it("domain cache key ignores domain case, changes with country, workspace and language, and starts with domain|", () => {
    const base = { workspaceId: "w", domain: "Example.com", countryIso: "us", languageCode: "en" };
    const k = domainCacheKey(base);
    expect(k.startsWith("domain|")).toBe(true);
    expect(k).toBe(domainCacheKey({ ...base, domain: "example.COM", countryIso: "US" }));
    expect(k).not.toBe(domainCacheKey({ ...base, countryIso: "GB" }));
    expect(k).not.toBe(domainCacheKey({ ...base, workspaceId: "w2" }));
    expect(k).not.toBe(domainCacheKey({ ...base, languageCode: "es" }));
  });
  it("SEO6 suggest and gap estimates come from config", () => {
    const l = SEO_PRICES.labs;
    expect(suggestEstimateUsd()).toBeCloseTo(l.perTaskUsd + (SEO_COMPETITORS.suggestions + 1) * l.perRowUsd, 8);
    expect(gapEstimateUsd(3)).toBeCloseTo(6 * l.perTaskUsd + 6 * SEO_COMPETITORS.gapRowsPerCall * l.perRowUsd, 8);
    console.log("shown", chargeShownUsd(suggestEstimateUsd(), 28), chargeShownUsd(gapEstimateUsd(3), 28), chargeShownUsd(gapEstimateUsd(5), 28));
    expect(chargeShownUsd(suggestEstimateUsd(), 28)).toBe(0.02);
    expect(chargeShownUsd(gapEstimateUsd(3), 28)).toBe(0.19);
    expect(chargeShownUsd(gapEstimateUsd(5), 28)).toBe(0.31);
  });
  it("SEO6 gap key ignores order, case and repeats; changes with the set; suggest key has no set", () => {
    const p = { workspaceId: "w", domain: "S.example", countryIso: "us", languageCode: "en" };
    const a = gapCacheKey({ ...p, competitors: ["b.example", "a.example"] });
    expect(gapCacheKey({ ...p, competitors: ["A.example", "b.example", "a.example"] })).toBe(a);
    expect(gapCacheKey({ ...p, competitors: ["b.example", "a.example", "c.example"] })).not.toBe(a);
    expect(a.startsWith("gap|")).toBe(true);
    expect(a.endsWith("|top10")).toBe(true);
    const s = suggestCacheKey(p);
    expect(s.startsWith("competitors|")).toBe(true);
    expect(s).not.toContain("a.example");
  });
});

describe("SEO4 planner estimate and cache key", () => {
  it("one Google Ads task, whatever the matrix size", () => {
    expect(plannerEstimateUsd()).toBe(SEO_PRICES.googleAdsLive.perTaskUsd);
    console.log("planner shown", chargeShownUsd(plannerEstimateUsd(), 28));
    expect(chargeShownUsd(plannerEstimateUsd(), 28)).toBeGreaterThan(0);
  });
  it("cache key ignores keyword order and changes with every part", () => {
    const base = { workspaceId: "w", locationId: "l", countryIso: "us", languageCode: "EN", keywords: ["b", "a"] };
    const k = plannerCacheKey(base);
    expect(k.startsWith("planner|")).toBe(true);
    expect(k).toBe(plannerCacheKey({ ...base, keywords: ["a", "b"], countryIso: "US", languageCode: "en" }));
    for (const o of [{ workspaceId: "x" }, { locationId: "x" }, { countryIso: "IN" }, { languageCode: "es" }, { keywords: ["a", "c"] }]) expect(plannerCacheKey({ ...base, ...o })).not.toBe(k);
    expect(plannerCacheKey({ ...base, keywords: Array.from({ length: 200 }, (_, i) => "keyword number " + i) }).length).toBeLessThanOrEqual(200);
  });
});
