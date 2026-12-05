import { describe, expect, it } from "vitest";
import { createTranslator } from "next-intl";
import seoKeywords from "../messages/pages/seoKeywords";
import seoKeywordsCost from "../messages/pages/seoKeywordsCost";
import { enT, type Tr } from "./seo-keywords";
import { cellText, filterGap, gapStateText, gapStates, sameSet, siteText, type GapRowView } from "./seo-competitors";
import { SITE_TABS, sitesHref, siteTab } from "./seo-sites";

const tc = createTranslator({ locale: "en", messages: { seoKeywordsCost: seoKeywordsCost.en }, namespace: "seoKeywordsCost" }) as unknown as Tr;
void seoKeywords;
const row = (keyword: string, sitePosition: number | null, ranks: number): GapRowView => ({
  keyword, searchVolume: 10, difficulty: 5, intent: null, sitePosition, siteUrl: null,
  cells: [...Array.from({ length: ranks }, () => ({ state: "ranks" as const, position: 3, url: null, etv: null })), { state: "not_top10" as const }],
});

describe("tabs", () => {
  it("sitesHref round-trips the competitors tab and its filters; unknown tabs read as the overview", () => {
    expect(SITE_TABS).toEqual(["overview", "competitors", "rank"]);
    const q = new URL(sitesHref({ ws: "w", site: "s", tab: "competitors", gapSite: "none", gapShared: "2", all: "1" }), "https://x.example").searchParams;
    expect(Object.fromEntries(q)).toEqual({ ws: "w", site: "s", tab: "competitors", gapSite: "none", gapShared: "2", all: "1" });
    expect(siteTab(q.get("tab") ?? undefined)).toBe("competitors");
    for (const bad of [undefined, "", "nope", "Competitors"]) expect(siteTab(bad)).toBe("overview");
  });
});

describe("filterGap", () => {
  const rows = [row("a", null, 1), row("b", 14, 2), row("c", null, 3)];
  it("keeps rows with no site position and rows ranked by two or more competitors; both off changes nothing", () => {
    expect(filterGap(rows, { siteNone: false, shared2: false })).toEqual(rows);
    expect(filterGap(rows, { siteNone: true, shared2: false }).map((r) => r.keyword)).toEqual(["a", "c"]);
    expect(filterGap(rows, { siteNone: false, shared2: true }).map((r) => r.keyword)).toEqual(["b", "c"]);
    const both = filterGap(rows, { siteNone: true, shared2: true });
    console.log("filtered", rows.length, "->", both.length);
    expect(both.map((r) => r.keyword)).toEqual(["c"]);
  });
});

describe("texts", () => {
  it("cells and the site line are plain sentences", () => {
    expect(cellText({ state: "ranks", position: 3, url: null, etv: null }, enT)).toBe("Position 3");
    expect(cellText({ state: "not_top10" }, enT)).toBe("Not in the top 10");
    expect(cellText({ state: "unknown" }, enT)).toBe("Not known (beyond the first 100 keywords)");
    expect(siteText({ sitePosition: 14 }, enT)).toBe("Your site: position 14");
    expect(siteText({ sitePosition: null }, enT)).toBe("Your site: not in the top 100");
  });
  it("the gap states cover never, checking, no data, partial and failed, with no code or enum in them", () => {
    const texts = [
      gapStates(null, { pending: false, failed: false }),
      gapStates(null, { pending: true, failed: false }),
      gapStates({ note: "no_data", missing: [] }, { pending: false, failed: false }),
      gapStates({ note: "partial", missing: ["a.example", "b.example"] }, { pending: false, failed: false }),
      gapStates({ note: null, missing: [] }, { pending: false, failed: true }),
    ].map((l) => l.map((s) => gapStateText(s, enT)).join(" "));
    expect(texts[0]).toMatch(/not been checked/);
    expect(texts[1]).toMatch(/Checking/);
    expect(texts[2]).toBe("No keywords found where these competitor websites are in the top 10 and your site is not.");
    expect(texts[3]).toContain("a.example, b.example");
    expect(texts[4]).toMatch(/failed/);
    for (const x of texts) expect(x).not.toMatch(/no_data|partial|FAILED|\b[A-Z_]{4,}\b|undefined/);
    expect(gapStateText({ kind: "failed" }, enT, tc)).toBe("The check failed. You were not charged.");
    expect(gapStates({ note: null, missing: [] }, { pending: false, failed: false })).toEqual([]);
  });
  it("sameSet ignores order", () => {
    expect(sameSet(["b.example", "a.example"], ["a.example", "b.example"])).toBe(true);
    expect(sameSet(["a.example"], ["a.example", "b.example"])).toBe(false);
  });
});
