import { describe, expect, it } from "vitest";
import { CoreError } from "../../errors";
import { SEO_LISTS, SEO_PLANNER, SEO_PRICES } from "../../config/seo";
import type { AdsItem } from "../keywords/fixtures";
import { cityPlainName, fillCells, plannerSelection } from "./cells";

const city = (n: string) => `${n},Texas,United States`;
const refuses = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(CoreError);
    expect((e as CoreError).code).toBe("INVALID_INPUT");
    return;
  }
  throw new Error("expected a refusal");
};

describe("cityPlainName", () => {
  it("is the first segment, lower-cased", () => {
    expect(cityPlainName("Round Rock,Texas,United States")).toBe("round rock");
    expect(cityPlainName("Austin TX,Texas,United States")).toBe("austin tx");
  });
});

describe("plannerSelection", () => {
  it("builds one cell per service and city in order", () => {
    const s = plannerSelection({ services: ["Water heater repair", "Drain cleaning"], cities: [city("Round Rock"), city("Austin")] });
    expect(s.cells.map((c) => c.keyword)).toEqual(["water heater repair round rock", "water heater repair austin", "drain cleaning round rock", "drain cleaning austin"]);
    expect(s.cells[0]).toMatchObject({ service: "Water heater repair", city: city("Round Rock"), sent: true, volume: null, trend: [] });
    expect(s.keywords).toEqual([...s.keywords].sort());
  });
  it("de-duplicates services and cities, keeping the first label", () => {
    const s = plannerSelection({ services: ["Plumber", " plumber  "], cities: [city("Austin"), city("Austin")] });
    expect(s.services).toEqual(["Plumber"]);
    expect(s.cities).toHaveLength(1);
    expect(s.cells).toHaveLength(1);
  });
  it("does not send a cell whose keyword fails the Ads check, but sends the same service with a short city", () => {
    const long = "a".repeat(75);
    const s = plannerSelection({ services: ["Teeth whitening (laser)", long, "Crown"], cities: [city("Austin"), city("Round Rock")] });
    const by = (svc: string, c: string) => s.cells.find((x) => x.service === svc && x.city === city(c))!;
    expect(by("Teeth whitening (laser)", "Austin").sent).toBe(false);
    expect(by(long, "Austin").sent).toBe(false);
    expect(by("Crown", "Austin").sent).toBe(true);
    expect(s.keywords).not.toContain(by(long, "Austin").keyword);
    const w = plannerSelection({ services: ["a b c d e f g h i", "Crown"], cities: [city("Round Rock")] });
    expect(w.cells[0]!.sent).toBe(false);
    const mid = plannerSelection({ services: ["b".repeat(70)], cities: [city("Rome"), city("Round Rock Texas City")] });
    expect(mid.cells.map((c) => c.sent)).toEqual([true, false]);
  });
  it("de-duplicates keywords and sorts them: two different cells that build one keyword are sent once", () => {
    // "Crown" + "Austin Texas" and "Crown austin" + ... would be "crown austin texas"; "Crown Austin" + "Texas" the same
    const s = plannerSelection({ services: ["Crown Austin", "Crown"], cities: [city("Texas"), city("Austin Texas")] });
    const same = s.cells.filter((c) => c.keyword === "crown austin texas");
    expect(same.map((c) => `${c.service}|${c.city}`)).toEqual([`Crown Austin|${city("Texas")}`, `Crown|${city("Austin Texas")}`]);
    expect(s.keywords.filter((k) => k === "crown austin texas")).toHaveLength(1);
    expect(new Set(s.keywords).size).toBe(s.keywords.length);
    expect(s.keywords).toEqual([...s.keywords].sort());
  });
  it("S1: a plus in a service is a space in the keyword, so what is sent is what comes back; two spellings are one keyword", () => {
    const s = plannerSelection({ services: ["Heating + Cooling", "Heating Cooling"], cities: [city("Austin")] });
    expect(s.cells.map((c) => c.keyword)).toEqual(["heating cooling austin", "heating cooling austin"]);
    expect(s.keywords).toEqual(["heating cooling austin"]);
    const filled = fillCells(s.cells, [{ keyword: "heating cooling austin", search_volume: 40, cpc: 2, competition: "LOW", monthly_searches: null }]);
    expect(filled.map((c) => c.volume)).toEqual([40, 40]);
  });
  it("S1: the answer matches when the provider drops or changes periods, hyphens and plus signs", () => {
    const sel = plannerSelection({ services: ["Plumber"], cities: [city("St. Louis"), city("Winston-Salem"), city("Coeur d'Alene")] });
    expect(sel.keywords).toEqual(["plumber coeur d'alene", "plumber st. louis", "plumber winston-salem"]);
    const ans = (keyword: string, v: number): AdsItem => ({ keyword, search_volume: v, cpc: null, competition: null, monthly_searches: null });
    const a = fillCells(sel.cells, [ans("plumber st louis", 1), ans("plumber winston salem", 2), ans("plumber coeur d'alene", 3)]);
    expect(a.map((c) => c.volume)).toEqual([1, 2, 3]);
    const b = fillCells(sel.cells, [ans("plumber st. louis", 4), ans("plumber winstonsalem", 9), ans("Plumber Winston-Salem", 5)]);
    expect(b.map((c) => c.volume)).toEqual([4, 5, null]);
  });
  it("S4: a null month in the provider's monthly searches is dropped, not copied", () => {
    const sel = plannerSelection({ services: ["Crown"], cities: [city("Austin")] });
    const ms = [{ year: 2026, month: 1, search_volume: 5 }, { year: 2026, month: 2, search_volume: null }, { year: 2026, month: 3, search_volume: 7 }];
    const cells = fillCells(sel.cells, [{ keyword: "crown austin", search_volume: 9, cpc: null, competition: null, monthly_searches: ms as never }]);
    expect(cells[0]!.trend).toEqual([5, 7]);
  });
  it("S5: two cities with one plain name are one column (the first), so the keyword is counted once", () => {
    const s = plannerSelection({ services: ["Plumber"], cities: ["Springfield,Illinois,United States", "Springfield,Missouri,United States", city("Austin")] });
    expect(s.cities).toEqual(["Springfield,Illinois,United States", city("Austin")]);
    expect(s.cells).toHaveLength(2);
    expect(s.keywords).toEqual(["plumber austin", "plumber springfield"]);
  });
  it("N1: a service that already holds the city as whole words is sent alone", () => {
    const s = plannerSelection({ services: ["Plumber Austin", "Plumber", "Plumber Austinville"], cities: [city("Austin")] });
    expect(s.cells.map((c) => c.keyword)).toEqual(["plumber austin", "plumber austin", "plumber austinville austin"]);
    expect(s.keywords).toEqual(["plumber austin", "plumber austinville austin"]);
  });
  it("N1: the city is skipped ONLY when the service equals it or ends with it; a city name elsewhere in the service still gets the city", () => {
    const kw = (service: string, c: string) => plannerSelection({ services: [service], cities: [c] }).cells[0]!.keyword;
    expect(kw("Mobile mechanic", "Mobile,Alabama,United States")).toBe("mobile mechanic mobile");
    expect(kw("Reading tutor", "Reading,England,United Kingdom")).toBe("reading tutor reading");
    expect(kw("New York pizza", "York,Pennsylvania,United States")).toBe("new york pizza york");
    expect(kw("Bath remodel", "Bath,England,United Kingdom")).toBe("bath remodel bath");
    expect(kw("Bathroom remodel", "Bath,England,United Kingdom")).toBe("bathroom remodel bath");
    expect(kw("Plumber Austin", city("Austin"))).toBe("plumber austin");
    expect(kw("Austin", city("Austin"))).toBe("austin");
    expect(kw("Plumber St. Louis", "St. Louis,Missouri,United States")).toBe("plumber st. louis");
  });
  it("fix 2: a period is a separator like a hyphen, so 1.5 and 15 stay different keywords while st. louis still matches st louis", () => {
    const s = plannerSelection({ services: ["1.5 ton AC repair", "15 ton AC repair"], cities: [city("Austin")] });
    expect(s.keywords).toEqual(["1.5 ton ac repair austin", "15 ton ac repair austin"]);
    const filled = fillCells(s.cells, [{ keyword: "15 ton ac repair austin", search_volume: 7, cpc: null, competition: null, monthly_searches: null }]);
    expect(filled.map((c) => c.volume)).toEqual([null, 7]);
    const a = fillCells(plannerSelection({ services: ["Plumber"], cities: [city("St. Louis")] }).cells, [{ keyword: "plumber st louis", search_volume: 3, cpc: null, competition: null, monthly_searches: null }]);
    expect(a[0]!.volume).toBe(3);
  });
  it("fix 3: which spelling of one key is sent does not depend on the order given, and the cache hash covers the keys", () => {
    const one = plannerSelection({ services: ["St. Louis plumber", "St Louis plumber"], cities: [city("Austin")] });
    const two = plannerSelection({ services: ["St Louis plumber", "St. Louis plumber"], cities: [city("Austin")] });
    expect(one.keywords).toEqual(two.keywords);
    expect(one.keywords).toHaveLength(1);
    expect(one.cells.map((c) => c.keyword)).toEqual([one.keywords[0], one.keywords[0]]);
    expect(two.cells.map((c) => c.keyword)).toEqual([two.keywords[0], two.keywords[0]]);
  });
  it("N2: zero-width and other invisible characters inside a service name are removed", () => {
    const s = plannerSelection({ services: ["Plum\u200bber\u00a0 repair\u2060", "\ufeffDrain\u202e cleaning"], cities: [city("Austin")] });
    expect(s.services).toEqual(["Plumber repair", "Drain cleaning"]);
    expect(s.cells.map((c) => c.keyword)).toEqual(["plumber repair austin", "drain cleaning austin"]);
  });
  it("refuses bad selections", () => {
    const ok = ["Crown"];
    const c1 = [city("Austin")];
    refuses(() => plannerSelection({ services: [], cities: c1 }));
    refuses(() => plannerSelection({ services: Array.from({ length: SEO_PLANNER.maxServices + 1 }, (_, i) => `service ${i}`), cities: c1 }));
    refuses(() => plannerSelection({ services: ["a"], cities: c1 }));
    refuses(() => plannerSelection({ services: ["a".repeat(SEO_PLANNER.serviceMaxChars + 1)], cities: c1 }));
    refuses(() => plannerSelection({ services: ok, cities: [] }));
    refuses(() => plannerSelection({ services: ok, cities: Array.from({ length: SEO_PLANNER.maxCities + 1 }, (_, i) => city(`City${i}`)) }));
    refuses(() => plannerSelection({ services: ["Teeth (laser)"], cities: c1 }));
  });
  it("canary: 10 x 5 gives 50 cells and 50 keywords; 20 x 10 gives 200", () => {
    const mk = (n: number, p: string) => Array.from({ length: n }, (_, i) => `${p}${String.fromCharCode(97 + i)}`);
    const a = plannerSelection({ services: mk(10, "svc"), cities: mk(5, "town").map(city) });
    const b = plannerSelection({ services: mk(20, "svc"), cities: mk(10, "town").map(city) });
    console.log("cells", a.cells.length, a.keywords.length, b.cells.length, b.keywords.length);
    expect([a.cells.length, a.keywords.length, b.cells.length, b.keywords.length]).toEqual([50, 50, 200, 200]);
  });
});

describe("fillCells", () => {
  const sel = plannerSelection({ services: ["Crown", "Bridge (x)"], cities: [city("Austin"), city("Dallas")] });
  const item = (keyword: string, over: Partial<AdsItem> = {}): AdsItem => ({ keyword, search_volume: 10, cpc: 1.5, competition: "HIGH", monthly_searches: null, ...over });
  it("matches by lower-cased keyword; unanswered is null, never 0", () => {
    const cells = fillCells(sel.cells, [item(" Crown Austin ", { monthly_searches: [{ year: 2026, month: 3, search_volume: 3 }, { year: 2026, month: 1, search_volume: 1 }] })]);
    expect(cells[0]).toMatchObject({ volume: 10, cpc: 1.5, competition: "HIGH", trend: [1, 3] });
    expect(cells[1]!.volume).toBeNull();
    expect(cells[2]).toMatchObject({ sent: false, volume: null });
  });
  it("keeps the latest 12 months, oldest first, and null for an odd competition", () => {
    const ms = Array.from({ length: 14 }, (_, i) => ({ year: 2025 + Math.floor(i / 12), month: (i % 12) + 1, search_volume: i }));
    const cells = fillCells(sel.cells, [item("crown austin", { competition: "weird", monthly_searches: [...ms].reverse() })]);
    expect(cells[0]!.trend).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(cells[0]!.competition).toBeNull();
  });
});

describe("caps", () => {
  it("fit one task and one list", () => {
    expect(SEO_PLANNER.maxServices * SEO_PLANNER.maxCities).toBeLessThanOrEqual(SEO_PRICES.googleAdsLive.maxKeywordsPerTask);
    expect(SEO_PLANNER.maxServices * SEO_PLANNER.maxCities).toBeLessThanOrEqual(SEO_LISTS.maxKeywords);
  });
});
