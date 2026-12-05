import { describe, expect, it } from "vitest";
import { createTranslator } from "next-intl";
import seoKeywords from "../messages/pages/seoKeywords";
import seoKeywordsCost from "../messages/pages/seoKeywordsCost";
import { actionPriceLine, canAfford, listsHref, ownPositionText, serpHref } from "./seo-lists";
import type { Tr } from "./seo-keywords";

const tc = createTranslator({ locale: "en", messages: { c: seoKeywordsCost.en }, namespace: "c" }) as unknown as Tr;
const t = createTranslator({ locale: "en", messages: { c: seoKeywords.en }, namespace: "c" }) as unknown as Tr;

describe("seo lists helpers", () => {
  it("serpHref round-trips the market and the workspace", () => {
    const href = serpHref({ keyword: "plumber near me", countryIso: "US", ws: "w1", location: "l1" });
    const q = new URL(`http://x${href}`);
    expect(q.pathname).toBe("/seo/serp");
    expect(Object.fromEntries(q.searchParams)).toEqual({ keyword: "plumber near me", country: "US", ws: "w1", location: "l1" });
    expect(serpHref({ keyword: "a b", countryIso: "GB" })).toBe("/seo/serp?keyword=a+b&country=GB");
    expect(serpHref({ run: "r1" })).toBe("/seo/serp?run=r1");
  });
  it("listsHref", () => {
    expect(listsHref()).toBe("/seo/lists");
    expect(listsHref({ ws: "w1", list: "l1" })).toBe("/seo/lists?ws=w1&list=l1");
  });
  it("ownPositionText says where the client is in plain words", () => {
    expect(ownPositionText({ localPackRank: 2, organicRank: null }, t)).toBe("In the map pack at 2; not in the top 10 results");
    expect(ownPositionText({ localPackRank: null, organicRank: 4 }, t)).toBe("Not in the map pack; in the top 10 results at 4");
    expect(ownPositionText({ localPackRank: 1, organicRank: 3 }, t)).toBe("In the map pack at 1; in the top 10 results at 3");
    expect(ownPositionText({ localPackRank: null, organicRank: null }, t)).toBe("Not in the map pack; not in the top 10 results");
  });
  it("canAfford: false when the credit is below the price; true when billing is off (null) or the price is 0", () => {
    expect(canAfford({ balanceUsd: 0.03, chargedUsd: 0.15 })).toBe(false);
    expect(canAfford({ balanceUsd: 0.15, chargedUsd: 0.15 })).toBe(true);
    expect(canAfford({ balanceUsd: null, chargedUsd: 0.15 })).toBe(true);
    expect(canAfford({ balanceUsd: 0, chargedUsd: 0 })).toBe(true);
  });
  it("actionPriceLine words live, sample, own-key and cached prices; the low-credit line names both numbers", () => {
    const base = { chargedUsd: 0.15, providerUsd: 0.114, cached: false, cachedAt: null, source: "live" as const, balanceUsd: 0.03 };
    expect(actionPriceLine(base, tc)).toBe("This costs $0.15 and your credit is $0.03. Top up in Billing.");
    expect(actionPriceLine({ ...base, balanceUsd: 5 }, tc)).toBe("This costs about $0.15 from your credit (balance $5.00).");
    expect(actionPriceLine({ ...base, balanceUsd: null }, tc)).toBe("This costs about $0.15.");
    expect(actionPriceLine({ ...base, source: "fixture" }, tc)).toMatch(/Free in sample mode/);
    expect(actionPriceLine({ ...base, byo: true }, tc)).toMatch(/your own account/);
    expect(actionPriceLine({ ...base, cached: true, cachedAt: "2026-11-01T10:00:00Z" }, tc)).toBe("Free: you already did this on 2026-11-01.");
  });
});
