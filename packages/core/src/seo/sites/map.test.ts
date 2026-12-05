import { describe, expect, it } from "vitest";
import { fixtureDomainOverview, fixtureRankedKeywords, fixtureRelevantPages } from "./fixtures";
import { fixtureKeywordTransport } from "../keywords/transport";
import { runDomainCalls } from "./run-domain";
import { mapOverview, mapRankedKeywords, mapTopPages } from "./map";

describe("domain answer mapping", () => {
  it("overview: etv, keywords and bands", () => {
    const o = mapOverview(fixtureDomainOverview());
    expect(o).toEqual({ etv: 1234.5, keywords: 180, bands: { top3: 15, p4to10: 40, p11to20: 30, p21to100: 95 }, newKeywords: 12, lostKeywords: 7 });
  });
  it("overview: no item is null", () => {
    expect(mapOverview(undefined)).toBeNull();
    expect(mapOverview({ items: [] })).toBeNull();
    expect(mapOverview({ items: [{}] })).toBeNull();
  });
  it("ranked keywords: fields mapped, missing volume is null not 0", () => {
    const r = mapRankedKeywords(fixtureRankedKeywords("x.example", 100));
    expect(r.items).toHaveLength(100);
    expect(r.items[0]).toEqual({ keyword: "fixture keyword 1", position: 1, searchVolume: 1000, url: "https://x.example/page-1", etv: 500, difficulty: 0, intent: "transactional", isNew: true });
    expect(r.items[99]!.keyword).toBe("fixture keyword 100");
    const m = mapRankedKeywords({ items: [{ keyword_data: { keyword: "a", keyword_info: {} }, ranked_serp_element: { serp_item: { rank_group: 3 } } }] });
    expect(m.items[0]).toMatchObject({ searchVolume: null, etv: null, url: null, difficulty: null, intent: null, isNew: false });
  });
  it("top pages: mapped, sorted by etv, items with no address dropped", () => {
    const p = mapTopPages({ items: [{ page_address: "https://a/1", metrics: { organic: { etv: 1, count: 2, pos_1: 1, pos_2_3: 1 } } }, { metrics: {} }, { page_address: "https://a/2", metrics: { organic: { etv: 9, count: 4 } } }] });
    expect(p.items).toEqual([
      { url: "https://a/2", etv: 9, keywords: 4, top3: 0 },
      { url: "https://a/1", etv: 1, keywords: 2, top3: 2 },
    ]);
    expect(mapTopPages(fixtureRelevantPages("x.example", 50)).items).toHaveLength(50);
  });
  const rk = (keyword: string, rank: number | undefined, vol: number | undefined, etv: number | undefined) => ({
    keyword_data: { keyword, keyword_info: vol === undefined ? {} : { search_volume: vol } },
    ranked_serp_element: { serp_item: { rank_group: rank, ...(etv === undefined ? {} : { etv }) } },
  });
  it("ranked keywords: visits desc, then position asc, then searches desc, then keyword asc", () => {
    const r = mapRankedKeywords({ items: [rk("c", 85, 10, 0), rk("a", 27, 10, 0), rk("b", 27, 10, 0), rk("d", 27, 50, 0), rk("e", 90, 5, 4), rk("f", 64, 10, 0)] });
    expect(r.items.map((i) => i.keyword)).toEqual(["e", "d", "a", "b", "f", "c"]);
  });
  it("ranked keywords: null visits, searches and a missing position sort last", () => {
    const r = mapRankedKeywords({ items: [rk("nov", 9, undefined, 0), rk("nopos", undefined, 10, 0), rk("noetv", 1, 10, undefined), rk("zero", 9, 10, 0), rk("vol", 9, 20, 0)] });
    expect(r.items.map((i) => i.keyword)).toEqual(["vol", "zero", "nov", "nopos", "noetv"]);
  });
  it("ranked keywords: two keywords that both lack a position keep the next keys (searches desc, then keyword asc)", () => {
    const r = mapRankedKeywords({ items: [rk("z", undefined, 10, 0), rk("a", undefined, 10, 0), rk("m", undefined, 50, 0), rk("p", 3, 1, 0)] });
    expect(r.items.map((i) => i.keyword)).toEqual(["p", "m", "a", "z"]);
  });
  it("top pages: equal visits go by keyword count desc, then url asc", () => {
    const pg = (url: string, etv: number, count: number) => ({ page_address: url, metrics: { organic: { etv, count } } });
    const p = mapTopPages({ items: [pg("a/1", 0, 1), pg("a/3", 0, 5), pg("a/2", 0, 5), pg("a/0", 2, 1)] });
    expect(p.items.map((i) => i.url)).toEqual(["a/0", "a/2", "a/3", "a/1"]);
  });
  it("ranked keywords request: the provider picks the 100 rows by visits, then position, then searches", async () => {
    const seen: Record<string, unknown> = {};
    const fx = fixtureKeywordTransport();
    await runDomainCalls(
      { ...fx, labsDomain: async (k, q) => { seen[k] = q.orderBy; return fx.labsDomain(k, q); } },
      { targetDomain: "x.example", locationCode: 2840, languageCode: "en" },
    );
    expect(seen.ranked_keywords).toEqual(["ranked_serp_element.serp_item.etv,desc", "ranked_serp_element.serp_item.rank_group,asc", "keyword_data.keyword_info.search_volume,desc"]);
  });
});
