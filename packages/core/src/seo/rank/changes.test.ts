import { describe, expect, it } from "vitest";
import { compareRankHistory } from "./changes";

const now = new Date("2026-12-21T12:00:00Z");
const h = (...r: [string, number | null][]) => r.map(([date, position]) => ({ date, position }));
const run = (keywords: { keyword: string; history: ReturnType<typeof h> }[], days = 7) => compareRankHistory(keywords, { days, now, shownMax: 50 });

describe("compareRankHistory", () => {
  it("splits dropped, improved, unchanged and no-comparison, biggest move first", () => {
    const out = run([
      { keyword: "dropped 3", history: h(["2026-12-14", 4], ["2026-12-18", 5], ["2026-12-21", 7]) },
      { keyword: "dropped 10", history: h(["2026-12-14", 2], ["2026-12-21", 12]) },
      { keyword: "fell out", history: h(["2026-12-14", 9], ["2026-12-21", null]) },
      { keyword: "improved", history: h(["2026-12-14", 8], ["2026-12-21", 3]) },
      { keyword: "entered", history: h(["2026-12-14", null], ["2026-12-21", 30]) },
      { keyword: "same", history: h(["2026-12-14", 5], ["2026-12-21", 5]) },
      { keyword: "single", history: h(["2026-12-21", 5]) },
      { keyword: "empty", history: [] },
    ]);
    expect(out.dropped.map((r) => r.keyword)).toEqual(["fell out", "dropped 10", "dropped 3"]);
    expect(out.dropped[2]).toMatchObject({ fromPosition: 4, toPosition: 7, change: -3, fromDate: "2026-12-14", toDate: "2026-12-21" });
    expect(out.improved.map((r) => r.keyword)).toEqual(["entered", "improved"]);
    expect(out).toMatchObject({ unchanged: 1, noComparison: 2, droppedCount: 3, improvedCount: 2 });
  });
  it("starts the window at the last reading on or before the cutoff, else the oldest in the window", () => {
    const out = run([
      { keyword: "old base", history: h(["2026-12-10", 1], ["2026-12-13", 4], ["2026-12-16", 9], ["2026-12-21", 6]) },
      { keyword: "young", history: h(["2026-12-17", 3], ["2026-12-21", 6]) },
    ]);
    expect(out.dropped.find((r) => r.keyword === "old base")).toMatchObject({ fromDate: "2026-12-13", fromPosition: 4 });
    expect(out.dropped.find((r) => r.keyword === "young")).toMatchObject({ fromDate: "2026-12-17", fromPosition: 3 });
  });
  it("cuts the lists but keeps the real totals", () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ keyword: `k${i}`, history: h(["2026-12-14", 1], ["2026-12-21", 2 + i]) }));
    const out = compareRankHistory(many, { days: 7, now, shownMax: 50 });
    expect(out.dropped).toHaveLength(50);
    expect(out.droppedCount).toBe(60);
  });
  it("weekly cadence: readings 8 and 1 days ago are compared for a 7 day window; a longer gap works too", () => {
    const out = run([
      { keyword: "weekly", history: h(["2026-12-13", 2], ["2026-12-20", 6]) },
      { keyword: "weekly older base", history: h(["2026-12-07", 2], ["2026-12-20", 3]) },
    ]);
    expect(out.dropped.map((r) => r.keyword)).toEqual(["weekly", "weekly older base"]);
    expect(out.dropped[0]).toMatchObject({ fromDate: "2026-12-13", toDate: "2026-12-20" });
    expect(out.noComparison).toBe(0);
  });
  it("a 90 day window keeps its start reading (nothing is clamped here)", () => {
    const out = run([{ keyword: "long", history: h(["2026-09-22", 3], ["2026-12-21", 8]) }], 90);
    expect(out.dropped[0]).toMatchObject({ fromDate: "2026-09-22", fromPosition: 3 });
  });
  it("a keyword whose newest reading is older than the window is stale, not dropped; null to null is notRanking", () => {
    const out = run([
      { keyword: "paused", history: h(["2026-12-01", 2], ["2026-12-05", 9]) },
      { keyword: "never", history: h(["2026-12-14", null], ["2026-12-21", null]) },
      { keyword: "steady", history: h(["2026-12-14", 4], ["2026-12-21", 4]) },
    ]);
    expect(out).toMatchObject({ stale: 1, notRanking: 1, unchanged: 1, droppedCount: 0, improvedCount: 0 });
  });
  it("100 keywords serialize under the assistant's limit, with the counts first", () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ keyword: `a long keyword phrase number ${i}`, history: h(["2026-12-14", 1], ["2026-12-21", 5 + i]) }));
    const out = { site: { id: "x", domain: "example.com" }, days: 7, tracked: true, ...compareRankHistory(many, { days: 7, now, shownMax: 25 }) };
    const json = JSON.stringify(out);
    expect(json.length).toBeLessThan(16_000);
    expect(Object.keys(out).slice(0, 5)).toEqual(["site", "days", "tracked", "droppedCount", "improvedCount"]);
    expect(out.droppedCount).toBe(100);
    expect(out.dropped).toHaveLength(25);
  });
});
