import { describe, expect, it } from "vitest";
import { createTranslator } from "next-intl";
import seoKeywordsCost from "../messages/pages/seoKeywordsCost";
import { enT, type Tr } from "./seo-keywords";
import { projectPrice, rankChange, rankPage, rankStates, rankStateText, sovNote, sovPoints, splitKeywords, type RankCheck } from "./seo-rank";
import { siteTab } from "./seo-sites";

const tc = createTranslator({ locale: "en", messages: { seoKeywordsCost: seoKeywordsCost.en }, namespace: "seoKeywordsCost" }) as unknown as Tr;
const check = (p: Partial<RankCheck> = {}): RankCheck => ({ checkId: "c", date: "2026-11-20T05:00:03.000Z", status: "done", skipReason: null, sovPercent: 42.5, sovBasis: "volume", sovCounted: 10, keywordCount: 10, resultsMissing: 0, ...p });

describe("rankChange", () => {
  it("reads a better, worse, equal, new and lost position", () => {
    expect(rankChange({ latest: 3, previous: 7 })).toEqual({ dir: "up", by: 4 });
    expect(rankChange({ latest: 9, previous: 2 })).toEqual({ dir: "down", by: 7 });
    expect(rankChange({ latest: 5, previous: 5 })).toEqual({ dir: "same" });
    expect(rankChange({ latest: 5, previous: null })).toEqual({ dir: "new" });
    expect(rankChange({ latest: 5, previous: undefined })).toEqual({ dir: "new" });
    expect(rankChange({ latest: null, previous: 4 })).toEqual({ dir: "lost" });
    expect(rankChange({ latest: null, previous: null })).toEqual({ dir: "none" });
  });
});

describe("rankStates", () => {
  const tracker = { active: true };
  it("lists the states in order", () => {
    expect(rankStates({ tracker: null, checks: [], pending: false })).toEqual([{ key: "none" }]);
    expect(rankStates({ tracker: { active: false }, checks: [check()], pending: false }).map((s) => s.key)).toEqual(["paused", "ok"]);
    expect(rankStates({ tracker, checks: [check({ status: "skipped", skipReason: "credit_exhausted" })], pending: false })).toEqual([{ key: "skipped", reason: "credit_exhausted", date: "2026-11-20" }]);
    expect(rankStates({ tracker, checks: [check({ status: "failed" })], pending: false }).map((s) => s.key)).toEqual(["failed"]);
    expect(rankStates({ tracker, checks: [], pending: false }).map((s) => s.key)).toEqual(["no_data"]);
    expect(rankStates({ tracker, checks: [check()], pending: false }).map((s) => s.key)).toEqual(["ok"]);
    expect(rankStates({ tracker, checks: [check()], pending: true }).map((s) => s.key)).toEqual(["running", "ok"]);
  });
});

describe("rankStateText", () => {
  it("says each state in plain words, and never a price without the staff translator", () => {
    const at = "2026-11-21T05:00:00.000Z";
    const keys = ["budget_exceeded", "credit_exhausted", "platform_cap_exceeded"];
    for (const reason of keys) expect(rankStateText({ key: "skipped", reason, date: "2026-11-20" }, enT, { nextRunAt: at, tc })).toMatch(/Skipped on 2026-11-20: /);
    expect(rankStateText({ key: "skipped", reason: "budget_exceeded", date: "2026-11-20" }, enT, { nextRunAt: at, tc })).toContain("monthly budget");
    expect(rankStateText({ key: "failed" }, enT, { nextRunAt: at, tc })).toContain("not charged");
    expect(rankStateText({ key: "paused" }, enT, { nextRunAt: at, tc })).toContain("cancelled at no cost");
    // A role without money never gets a sentence about budget, credit or charges.
    for (const s of [{ key: "skipped", reason: "budget_exceeded", date: "2026-11-20" }, { key: "failed" }, { key: "paused" }, { key: "no_data" }] as const) {
      expect(rankStateText(s, enT, { nextRunAt: at, tc: null })).not.toMatch(/budget|credit|charge|cost|\$/i);
    }
    expect(rankStateText({ key: "skipped", reason: "budget_exceeded", date: "2026-11-20" }, enT, { nextRunAt: at })).toBe("Skipped on 2026-11-20.");
    expect(rankStateText({ key: "none" }, enT, { nextRunAt: at })).toBe("");
    const noData = rankStateText({ key: "no_data" }, enT, { nextRunAt: at, tc: null, price: "$0.08" });
    expect(noData).toContain("2026-11-21 05:00");
    expect(noData).not.toContain("$");
    expect(rankStateText({ key: "no_data" }, enT, { nextRunAt: at, tc, price: "$0.08" })).toContain("$0.08");
  });
});

describe("share of voice helpers", () => {
  it("draws finished checks oldest first and skips checks without a value", () => {
    const pts = sovPoints([check({ checkId: "3", date: "2026-11-22T05:00:00Z", sovPercent: 50 }), check({ checkId: "2", status: "skipped", sovPercent: null }), check({ checkId: "1", date: "2026-11-20T05:00:00Z", sovPercent: 40 })]);
    expect(pts).toEqual([{ date: "2026-11-20", value: 40 }, { date: "2026-11-22", value: 50 }]);
  });
  it("explains the basis in words", () => {
    expect(sovNote(check({ sovBasis: "equal" }), enT)).toContain("every keyword counts the same");
    expect(sovNote(check({ sovCounted: 7, keywordCount: 10 }), enT)).toContain("3 of 10 keywords have no search volume");
    expect(sovNote(check({ resultsMissing: 2, sovCounted: 8 }), enT)).toContain("2 keywords");
    expect(sovNote(check({ status: "failed" }), enT)).toBe("");
    expect(sovNote(undefined, enT)).toBe("");
  });
});

describe("projectPrice", () => {
  const pricing = { perKeywordUsd: 0.0016, listPerKeywordUsd: 0.0016, checksPerMonth: { daily: 30, weekly: 30 / 7 }, byo: false };
  it("matches the server for 50 keywords", () => {
    expect(projectPrice(pricing, 50, "daily")).toEqual({ perCheckUsd: 0.08, monthlyUsd: 2.4, listPerCheckUsd: 0.08, listMonthlyUsd: 2.4 });
    expect(projectPrice(pricing, 50, "weekly").monthlyUsd).toBe(0.35);
  });
  it("charges nothing in sample mode but keeps the live price", () => {
    expect(projectPrice({ ...pricing, perKeywordUsd: 0 }, 50, "daily")).toEqual({ perCheckUsd: 0, monthlyUsd: 0, listPerCheckUsd: 0.08, listMonthlyUsd: 2.4 });
  });
});

describe("misc", () => {
  it("reads a tab and splits keywords", () => {
    expect(siteTab("rank")).toBe("rank");
    expect(siteTab("nope")).toBe("overview");
    expect(splitKeywords(" a b \n\n c, d ")).toEqual(["a b", "c", "d"]);
  });
});

describe("rankPage (FX3): the ranking page of a keyword", () => {
  it("a link when the page is known, 'unknown' when a position has no usable page (a wrapped result), nothing without a position", () => {
    expect(rankPage({ position: 3, url: "https://a.example/x" })).toEqual({ kind: "link", url: "https://a.example/x" });
    expect(rankPage({ position: 3, url: null })).toEqual({ kind: "unknown" });
    expect(rankPage({ position: 3, url: "javascript:alert(1)" })).toEqual({ kind: "unknown" });
    expect(rankPage({ position: null, url: null })).toEqual({ kind: "none" });
    expect(rankPage(null)).toEqual({ kind: "none" });
  });
});
