import { describe, expect, it } from "vitest";
import { interleaveRows } from "./interleave";
import { normalizeIntent } from "./intent";
import { isAdsKeyword } from "./ads-keyword";
import { mapLabsItems } from "./labs-items";

describe("ported OpenSEO helpers", () => {
  it("interleaves, dedupes by keyword and stops at the limit", () => {
    const a = [{ keyword: "plumber" }, { keyword: "plumber near me" }, { keyword: "emergency plumber" }];
    const b = [{ keyword: "plumber near me" }, { keyword: "drain cleaning" }];
    expect(interleaveRows(a, b, 4).map((r) => r.keyword)).toEqual(["plumber", "plumber near me", "drain cleaning", "emergency plumber"]);
  });
  it("normalizes intent", () => {
    expect(normalizeIntent("Commercial")).toBe("commercial");
    expect(normalizeIntent("transactional")).toBe("transactional");
    expect(normalizeIntent(null)).toBe("unknown");
  });
  it("rejects keywords Google Ads would fail the whole task on", () => {
    expect(isAdsKeyword("plumber austin")).toBe(true);
    expect(isAdsKeyword("plumber, austin")).toBe(false);
    expect(isAdsKeyword("a ".repeat(11).trim())).toBe(false);
    expect(isAdsKeyword("x".repeat(81))).toBe(false);
    expect(isAdsKeyword("plumber 🔧")).toBe(false);
  });
  // DataForSEO's list of characters a Google Ads task refuses: https://dataforseo.com/help-center/using-symbols-in-keywords-when-setting-a-google-ads-task (read 2026-11-18)
  it.each([..."!@%^(){}=;~`<>?\\|,*", "\u2015"])("rejects the documented character %j", (ch) => {
    expect(isAdsKeyword(`plumber ${ch} austin`)).toBe(false);
  });
  it.each([
    ["a flag (two regional indicators)", "plumber \u{1F1FA}\u{1F1F8}"],
    ["a keycap sequence", "plumber 1\u20E3"],
    ["an astral letter (math bold)", "plumber \u{1D400}"],
    ["a CJK extension B ideograph", "plumber \u{20000}"],
  ])("rejects %s (4-byte or keycap)", (_n, k) => {
    expect(isAdsKeyword(k)).toBe(false);
  });
  it.each(["caf\u00e9 \u00e9l\u00e8ve austin", "\u0928\u0932 \u0915\u0940 \u092e\u0930\u092e\u094d\u092e\u0924", "coeur d'alene plumber", "winston-salem plumber", "st. louis plumber", "ben & jerry plumber", "plumber 24/7", "x".repeat(80), "a b c d e f g h i j"])("still accepts %j", (k) => {
    expect(isAdsKeyword(k)).toBe(true);
  });
  it("maps Labs items, lowercases and dedupes", () => {
    const rows = mapLabsItems([
      { keyword: "Plumber", keyword_info: { search_volume: 1000, cpc: 12.5, competition: 0.4, monthly_searches: [{ year: 2026, month: 10, search_volume: 900 }] }, keyword_properties: { keyword_difficulty: 37 }, search_intent_info: { main_intent: "commercial" } },
      { keyword: "plumber" },
      { keyword: null },
    ]);
    expect(rows).toEqual([
      { keyword: "plumber", searchVolume: 1000, trend: [{ year: 2026, month: 10, searchVolume: 900 }], cpc: 12.5, competition: 0.4, keywordDifficulty: 37, intent: "commercial" },
    ]);
  });
});
