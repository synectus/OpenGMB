import { describe, expect, it } from "vitest";
import { fixtureCompetitorsDomain, fixtureDomainIntersection } from "./fixtures";
import { mapSuggestions, mergeGap } from "./map";

const el = (rank: number, etv: number | null = 10, url = "https://x.example/p") => ({ type: "organic", rank_group: rank, url, etv });
const item = (keyword: string, first: unknown, second?: unknown, vol: number | null = 100) => ({
  keyword_data: { keyword, keyword_info: { search_volume: vol }, keyword_properties: { keyword_difficulty: 30 }, search_intent_info: { main_intent: "commercial" } },
  first_domain_serp_element: first,
  ...(second === undefined ? {} : { second_domain_serp_element: second }),
});
const answer = (rows: unknown[], total?: number) => ({ total_count: total ?? rows.length, items: rows });
const C = ["a.example", "b.example", "c.example"];

describe("mapSuggestions", () => {
  it("drops the target, a www repeat and localhost; keeps ten in provider order", () => {
    const raw = fixtureCompetitorsDomain("riverside.harbourlight.example", 20);
    const out = mapSuggestions(raw, "riverside.harbourlight.example");
    console.log("suggestions", raw.items.length, "->", out.length);
    expect(raw.items.length).toBe(13);
    expect(out.map((s) => s.domain)).toEqual(["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"].map((n) => `rival-${n}.example`));
    expect(out[0]).toMatchObject({ sharedKeywords: 150, etv: 6000, keywords: 900 });
  });
  it("drops a subdomain of the site but keeps a lookalike name", () => {
    const out = mapSuggestions({ items: [{ domain: "blog.site.example", intersections: 9 }, { domain: "www.site.example", intersections: 8 }, { domain: "notsite.example", intersections: 7 }] }, "site.example");
    expect(out.map((s) => s.domain)).toEqual(["notsite.example"]);
  });
  it("a missing average position is null, never 0", () => {
    const out = mapSuggestions({ items: [{ domain: "z.example", intersections: 3 }] }, "s.example");
    expect(out[0]).toMatchObject({ avgPosition: null, etv: null, keywords: null, sharedKeywords: 3 });
  });
  it("sorts by shared keywords itself when the provider did not", () => {
    const out = mapSuggestions({ items: [{ domain: "low.example", intersections: 1 }, { domain: "high.example", intersections: 9 }] }, "s.example");
    expect(out.map((s) => s.domain)).toEqual(["high.example", "low.example"]);
  });
});

describe("mergeGap", () => {
  it("canary: the fixture calls produce rows", () => {
    const a = fixtureDomainIntersection({ target1: "a.example", target2: "s.example", intersections: false, limit: 100 });
    const b = fixtureDomainIntersection({ target1: "a.example", target2: "s.example", intersections: true, limit: 100 });
    const m = mergeGap(["a.example"], [{ absent: a, behind: b }]);
    console.log("fixture rows", m.rows.length);
    expect(m.rows.length).toBe(30);
    expect(m.competitors[0]!.complete).toBe(true);
  });
  it("two competitors on one keyword give one row with two ranks cells and no site position", () => {
    const m = mergeGap(C, [{ absent: answer([item("plumber", el(3))]), behind: answer([]) }, { absent: answer([item("plumber", el(5))]), behind: answer([]) }, { absent: answer([]), behind: answer([]) }]);
    expect(m.rows).toHaveLength(1);
    expect(m.rows[0]!.cells.map((c) => c.state)).toEqual(["ranks", "ranks", "not_top10"]);
    expect(m.rows[0]!.sitePosition).toBeNull();
  });
  it("the site's position comes from a behind call; the lowest of several wins", () => {
    const m = mergeGap(C, [
      { absent: answer([]), behind: answer([item("k", el(2), el(14, 1, "https://s.example/a"))]) },
      { absent: answer([]), behind: answer([item("K", el(4), el(12, 1, "https://s.example/b"))]) },
      { absent: answer([]), behind: answer([]) },
    ]);
    expect(m.rows).toHaveLength(1);
    expect(m.rows[0]).toMatchObject({ sitePosition: 12, siteUrl: "https://s.example/b" });
  });
  it("second element null, absent or empty all mean no site position", () => {
    for (const second of [null, undefined, {}]) {
      const m = mergeGap(["a.example"], [{ absent: answer([item("k", el(1), second)]), behind: answer([]) }]);
      expect(m.rows[0]!.sitePosition).toBeNull();
    }
  });
  it("complete competitors are not_top10, truncated ones unknown, failed ones unknown and incomplete", () => {
    const m = mergeGap(C, [
      { absent: answer([item("k", el(1))]), behind: answer([]) },
      { absent: answer([item("other", el(1))], 250), behind: answer([]) },
      { absent: new Error("x"), behind: answer([]) },
    ]);
    expect(m.competitors.map((c) => c.complete)).toEqual([true, false, false]);
    const k = m.rows.find((r) => r.keyword === "k")!;
    expect(k.cells.map((c) => c.state)).toEqual(["ranks", "unknown", "unknown"]);
    expect(m.competitors[2]!.absent).toBeNull();
  });
  it("keywords differing in case and spaces are one row", () => {
    const m = mergeGap(["a.example", "b.example"], [{ absent: answer([item(" Plumber Austin ", el(1))]), behind: answer([]) }, { absent: answer([item("plumber austin", el(2))]), behind: answer([]) }]);
    expect(m.rows).toHaveLength(1);
    expect(m.rows[0]!.keyword).toBe("plumber austin");
  });
  it("shows the lower-case spelling whatever order the answers came in; without one, the smallest", () => {
    for (const spellings of [["Plumber", "PLUMBER", "plumber"], ["plumber", "PLUMBER", "Plumber"]]) {
      const m = mergeGap(["a.example"], [{ absent: answer(spellings.map((k) => item(k, el(2)))), behind: answer([]) }]);
      expect(m.rows.map((r) => r.keyword)).toEqual(["plumber"]);
    }
    const m = mergeGap(["a.example"], [{ absent: answer([item("Plumber", el(2)), item("PLUMBER", el(3))]), behind: answer([]) }]);
    expect(m.rows[0]!.keyword).toBe("PLUMBER");
  });
  it("a behind row with the site at 8 (inside the top 10) is not a gap, even if another competitor lists the keyword", () => {
    const m = mergeGap(["a.example", "b.example"], [
      { absent: answer([]), behind: answer([item("probe", el(4), el(8))]) },
      { absent: answer([item("probe", el(2)), item("real", el(1))]), behind: answer([]) },
    ]);
    expect(m.rows.map((r) => r.keyword)).toEqual(["real"]);
    const only = mergeGap(["a.example"], [{ absent: answer([]), behind: answer([item("probe", el(4), el(10))]) }]);
    expect(only.rows).toHaveLength(0);
  });
  it("a row with the competitor outside the top 10 but the site at 6 still drops the keyword", () => {
    const m = mergeGap(["a.example", "b.example"], [
      { absent: answer([item("probe", el(14), el(6)), item("real", el(1))]), behind: answer([]) },
      { absent: answer([item("probe", el(3))]), behind: answer([]) },
    ]);
    expect(m.rows.map((r) => r.keyword)).toEqual(["real"]);
  });
  it("a behind row whose site element is null, missing or empty is skipped, not shown as 'not in the top 100'", () => {
    for (const second of [null, undefined, {}]) {
      const m = mergeGap(["a.example"], [{ absent: answer([]), behind: answer([item("k", el(1), second)]) }]);
      expect(m.rows).toHaveLength(0);
    }
  });
  it("a row without a usable top-10 position is dropped, a missing number is null", () => {
    const m = mergeGap(["a.example"], [{ absent: answer([item("far", el(11)), item("nopos", {}), item("ok", el(4), undefined, null)]), behind: answer([]) }]);
    expect(m.rows.map((r) => r.keyword)).toEqual(["ok"]);
    expect(m.rows[0]!.searchVolume).toBeNull();
  });
  it("order: etv, then position, then searches, then keyword; the same in any answer order", () => {
    const rows = [
      item("e", el(2, 50), undefined, 10),
      item("d", el(1, 50), undefined, 10),
      item("c", el(1, 50), undefined, 500),
      item("b", el(1, 50), undefined, 500),
      item("a", el(9, 999), undefined, 1),
      item("n", el(1, null), undefined, 9999),
    ];
    const expected = ["a", "b", "c", "d", "e", "n"];
    const one = mergeGap(["a.example"], [{ absent: answer(rows), behind: answer([]) }]);
    const two = mergeGap(["a.example"], [{ absent: answer([...rows].reverse()), behind: answer([]) }]);
    console.log("order rows", one.rows.length);
    expect(one.rows.map((r) => r.keyword)).toEqual(expected);
    expect(two.rows.map((r) => r.keyword)).toEqual(expected);
  });
});
