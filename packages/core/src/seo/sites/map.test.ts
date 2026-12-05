import { describe, expect, it } from "vitest";
import { fixtureDomainOverview, fixtureRankedKeywords, fixtureRelevantPages } from "./fixtures";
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
  it("ranked keywords: order kept, fields mapped, missing volume is null not 0", () => {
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
});
