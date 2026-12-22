import { describe, expect, it } from "vitest";
import { enTc } from "./rank-tracking";
import { canSearch, finderPriceLine, parseCoord, ratingText, scanButton, type FinderQuote } from "./business-finder";

const live: FinderQuote = { chargedUsd: 0.01, providerUsd: 0.002, cached: false, cachedAt: null, source: "live", byo: false, wouldExceed: false, balanceUsd: 5 };

describe("business finder helpers", () => {
  it("reads a typed coordinate within its range", () => {
    expect(parseCoord(" 30.2672 ", 90)).toBe(30.2672);
    expect(parseCoord("-97.7", 180)).toBe(-97.7);
    for (const bad of ["", "abc", "91"]) expect(parseCoord(bad, 90)).toBeNull();
    expect(parseCoord("181", 180)).toBeNull();
  });
  it("says what a click costs", () => {
    expect(finderPriceLine(live, enTc)).toContain("$0.01");
    expect(finderPriceLine({ ...live, cached: true, cachedAt: "2026-12-20T10:00:00Z" }, enTc)).toContain("2026-12-20");
    expect(finderPriceLine({ ...live, byo: true }, enTc)).toMatch(/own/i);
    expect(finderPriceLine({ ...live, source: "fixture" }, enTc)).toMatch(/sample/i);
  });
  it("blocks a search the credit or budget cannot cover", () => {
    expect(canSearch(null)).toBe(false);
    expect(canSearch(live)).toBe(true);
    expect(canSearch({ ...live, balanceUsd: 0 })).toBe(false);
    expect(canSearch({ ...live, wouldExceed: true })).toBe(false);
    expect(canSearch({ ...live, balanceUsd: 0, cached: true })).toBe(true);
  });
  it("formats a rating", () => {
    expect(ratingText(4.55, 120)).toBe("4.5 (120)".replace("4.5", (4.55).toFixed(1)));
    expect(ratingText(null, null)).toBe("-");
  });
  it("a row's Quick scan is off until its price is known and fits, carries the speed, and names the price", () => {
    expect(scanButton(null, enTc)).toMatchObject({ enabled: false, speed: null });
    expect(scanButton({ estimateUsd: 0.019, wouldExceed: true, speed: "standard" }, enTc).enabled).toBe(false);
    const ok = scanButton({ estimateUsd: 0.019, wouldExceed: false, speed: "fast" }, enTc);
    expect(ok).toMatchObject({ enabled: true, speed: "fast" });
    expect(ok.label).toContain("$0.02");
  });
});
