import { describe, expect, it } from "vitest";
import { taskPriceUsd } from "../../config/geogrid";
import { SEO_RANK } from "../../config/seo";
import { estimateCostUsd, roundUpUsd } from "../../geogrid/cost";
import { encodeForProvider, normalizeRankKeywords } from "./keywords";
import { siteMatch } from "./match";
import { rankPrice } from "./price";
import { shareOfVoice } from "./sov";

describe("normalizeRankKeywords", () => {
  it("normalises, de-duplicates and refuses operators and long keywords", () => {
    const r = normalizeRankKeywords([" Plumber  Austin", "plumber austin", "", "site:x.com plumber", "a".repeat(81)]);
    expect(r.keywords).toEqual(["plumber austin"]);
    expect(r.refused).toEqual([
      { keyword: "site:x.com plumber", reason: "operator" },
      { keyword: "a".repeat(81), reason: "too_long" },
    ]);
  });
  it("treats the same set in another order as the same set", () => {
    const a = normalizeRankKeywords(["b one", "A two"]).keywords.slice().sort();
    const b = normalizeRankKeywords(["a two", "B ONE"]).keywords.slice().sort();
    expect(a).toEqual(b);
  });
  it("refuses intitle: inside a phrase but allows a plain colon-free phrase", () => {
    expect(normalizeRankKeywords(["best intitle:x"]).refused[0]?.reason).toBe("operator");
    expect(normalizeRankKeywords(["ratio 3:1 mix"]).keywords).toEqual(["ratio 3:1 mix"]);
  });
});

describe("encodeForProvider", () => {
  it("escapes percent and plus", () => {
    expect(encodeForProvider("c++ 100% guide")).toBe("c%2B%2B 100%25 guide");
  });
});

describe("siteMatch", () => {
  const items = [
    { rank: 3, domain: "blog.site.example" },
    { rank: 5, domain: "www.site.example", url: "https://www.site.example/a" },
    { rank: 9, domain: "site.example", url: "https://site.example/b" },
  ];
  it("counts www and the bare domain, not subdomains; best position wins", () => {
    expect(siteMatch(items, "site.example")).toEqual({ position: 5, url: "https://www.site.example/a" });
    expect(siteMatch(items, "blog.site.example")).toMatchObject({ position: 3 });
    expect(siteMatch(items, "other.example")).toBeNull();
  });
});

describe("shareOfVoice", () => {
  const model = SEO_RANK.sov.model;
  it("weights by volume and leaves out keywords with no volume", () => {
    const r = shareOfVoice([{ v: 100, p: 1, collected: true }, { v: 100, p: 2, collected: true }, { v: null, p: 1, collected: true }], model);
    expect(r).toEqual({ percent: 75, basis: "volume", counted: 2, resultsMissing: 0 });
  });
  it("counts every keyword equally when none has a volume", () => {
    const r = shareOfVoice([{ v: null, p: 1, collected: true }, { v: null, p: null, collected: true }], model);
    expect(r).toEqual({ percent: 50, basis: "equal", counted: 2, resultsMissing: 0 });
  });
  it("excludes failed keywords and returns null when all failed", () => {
    const r = shareOfVoice([{ v: 100, p: 1, collected: true }, { v: 100, p: null, collected: false }], model);
    expect(r).toEqual({ percent: 100, basis: "volume", counted: 1, resultsMissing: 1 });
    expect(shareOfVoice([{ v: 1, p: 1, collected: false }], model)).toBeNull();
  });
  it("gives weight 0 beyond position 20", () => {
    expect(shareOfVoice([{ v: 10, p: 21, collected: true }], model)?.percent).toBe(0);
  });
});

const PER_RUN = estimateCostUsd({ driverId: "dataforseo_serp", points: 1, keywordCount: 1, markupPercent: 28 });

describe("rankPrice", () => {
  it("prices 50 daily keywords", () => {
    expect(rankPrice({ keywords: 50, schedule: "daily", markupPercent: 28, byo: false })).toEqual({
      perCheckUsd: roundUpUsd(PER_RUN * 50),
      projectedMonthlyUsd: 3.6,
      checksPerMonth: 30,
      providerPerCheckUsd: roundUpUsd(taskPriceUsd("dataforseo_serp", "standard") * 50),
    });
    // FX3 sanity: 3 SERP pages x $0.0006 = $0.0018 provider, x 1.28 rounded up = $0.0024 per keyword; 50 keywords = $0.12 and $0.09 at the provider.
    expect(PER_RUN).toBe(0.0024);
    expect(rankPrice({ keywords: 50, schedule: "daily", markupPercent: 28, byo: false })).toMatchObject({ perCheckUsd: 0.12, providerPerCheckUsd: 0.09 });
  });
  it("prices weekly and own key", () => {
    const w = rankPrice({ keywords: 50, schedule: "weekly", markupPercent: 28, byo: false });
    expect(w.perCheckUsd).toBe(0.12);
    expect(w.projectedMonthlyUsd).toBe(0.52); // 0.12 x 30 / 7 = 0.514, rounded up to whole cents
    const b = rankPrice({ keywords: 50, schedule: "daily", markupPercent: 28, byo: true });
    expect(b.perCheckUsd).toBe(0);
    expect(b.projectedMonthlyUsd).toBe(0);
  });
});

describe("SEO_RANK config", () => {
  it("has 20 strictly decreasing weights from 1 to 0.05", () => {
    const w = SEO_RANK.sov.weights;
    expect(w).toHaveLength(20);
    expect(w[0]).toBe(1);
    expect(w[19]).toBe(0.05);
    for (let i = 1; i < 20; i++) expect(w[i]!).toBeLessThan(w[i - 1]!);
  });
});
