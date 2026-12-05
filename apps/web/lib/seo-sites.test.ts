import { describe, expect, it } from "vitest";
import { createTranslator } from "next-intl";
import seoKeywords from "../messages/pages/seoKeywords";
import seoKeywordsCost from "../messages/pages/seoKeywordsCost";
import { enT, type Tr } from "./seo-keywords";
import { NOT_A_SITE_HOSTS, bandRows, chargedPrice, hostFromWebsite, httpLink, siteState, siteStateText, sitesHref, type SiteState } from "./seo-sites";

const tc = createTranslator({ locale: "en", messages: { seoKeywordsCost: seoKeywordsCost.en }, namespace: "seoKeywordsCost" }) as unknown as Tr;

describe("sitesHref", () => {
  it("builds the site link and the prefill link, and round-trips", () => {
    expect(sitesHref()).toBe("/seo/sites");
    expect(sitesHref({ ws: "w", site: "s" })).toBe("/seo/sites?ws=w&site=s");
    const href = sitesHref({ ws: "w", location: "l", website: "https://a.example/x?y=1", country: "GB" });
    const q = new URL(href, "https://x.example").searchParams;
    expect(Object.fromEntries(q)).toEqual({ ws: "w", location: "l", website: "https://a.example/x?y=1", country: "GB" });
  });
});

describe("hostFromWebsite", () => {
  it("gives the host, and an empty string for garbage", () => {
    expect(hostFromWebsite("https://www.riverside.harbourlight.example/start")).toBe("riverside.harbourlight.example");
    expect(hostFromWebsite("Example.com")).toBe("example.com");
    for (const bad of ["", null, undefined, "not a url", "http://", "localhost"]) expect(hostFromWebsite(bad as string)).toBe("");
  });
  it("gives no host for a social profile, link shortener or platform page, and for their subdomains", () => {
    expect(NOT_A_SITE_HOSTS.length).toBeGreaterThan(0);
    for (const h of NOT_A_SITE_HOSTS) {
      expect(hostFromWebsite(`https://${h}/riverside`), h).toBe("");
      expect(hostFromWebsite(`https://www.${h}/riverside`), `www.${h}`).toBe("");
      expect(hostFromWebsite(`https://m.${h}/riverside`), `m.${h}`).toBe("");
    }
    expect(hostFromWebsite("https://www.facebook.com/riverside")).toBe("");
    // a look-alike or a business that merely contains the name is still a site
    expect(hostFromWebsite("https://notfacebook.com")).toBe("notfacebook.com");
    expect(hostFromWebsite("https://facebook.com.riverside.example")).toBe("facebook.com.riverside.example");
  });
});

describe("httpLink", () => {
  it("accepts http and https, refuses every other scheme and garbage", () => {
    expect(httpLink("https://a.example/x?y=1")?.href).toBe("https://a.example/x?y=1");
    expect(httpLink("http://a.example")?.hostname).toBe("a.example");
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "ftp://a.example", "//a.example/x", "/x", "a.example/x", "", null, undefined]) expect(httpLink(bad as string), String(bad)).toBeNull();
  });
});

describe("bandRows", () => {
  it("four labelled rows in order, shares adding to 100", () => {
    const rows = bandRows({ top3: 5, p4to10: 10, p11to20: 3, p21to100: 40 });
    expect(rows.map((r) => r.key)).toEqual(["top3", "p4to10", "p11to20", "p21to100"]);
    expect(rows.map((r) => r.label)).toEqual(["Top 3", "4 to 10", "11 to 20", "21 to 100"]);
    expect(rows.reduce((a, r) => a + r.share, 0)).toBe(100);
    expect(bandRows({ top3: 1, p4to10: 1, p11to20: 1, p21to100: 0 }).reduce((a, r) => a + r.share, 0)).toBe(100);
    expect(bandRows({ top3: 0, p4to10: 0, p11to20: 0, p21to100: 0 }).map((r) => r.share)).toEqual([0, 0, 0, 0]);
  });
});

describe("siteStateText", () => {
  const done = { note: null, missing: [] as string[] };
  const idle = { pending: false, failed: false };
  const cases: [string, SiteState][] = [
    ["never", siteState(null, idle)[0]!],
    ["running", siteState(null, { ...idle, pending: true })[0]!],
    ["no_data", siteState({ ...done, note: "no_data" }, idle)[0]!],
    ["partial", siteState({ ...done, note: "partial", missing: ["top_pages"] }, idle)[0]!],
    ["failed", siteState(null, { ...idle, failed: true })[0]!],
  ];
  it("a plain sentence for every state, with no code or enum in it", () => {
    expect(cases.length).toBe(5);
    for (const [name, s] of cases) {
      for (const text of [siteStateText(s, enT, { country: "United States" }), siteStateText(s, enT, { country: "United States", tc })]) {
        expect(text.length, name).toBeGreaterThan(10);
        expect(text, name).not.toMatch(/no_data|top_pages|ranked_keywords|queued|\d{3}\b|\{|\}/);
      }
    }
    expect(siteStateText(cases[3]![1], enT, { country: "x" })).toContain("the top pages");
  });
  it("a client sentence never mentions charges; the staff one does", () => {
    expect(siteStateText(cases[2]![1], enT, { country: "US" })).not.toMatch(/charge/i);
    expect(siteStateText(cases[2]![1], enT, { country: "US", tc, price: "$0.05" })).toContain("This check cost $0.05.");
    expect(siteStateText(cases[2]![1], enT, { country: "US", tc, price: "$0.05" })).not.toMatch(/not charged/);
    expect(siteStateText(cases[4]![1], enT, { country: "US", tc })).toMatch(/not charged/); // a failed check is still free
    expect(JSON.stringify(seoKeywords.en)).not.toMatch(/not charged|cost \$|This check cost/i);
  });
  it("a no-data sentence shows a price only when the platform charged; own key, fixture and clients show none", () => {
    const fmt = (n: number) => `$${n.toFixed(2)}`;
    expect(chargedPrice({ byo: false, chargedUsd: 0.05 }, fmt)).toBe("$0.05");
    expect(chargedPrice({ byo: true, chargedUsd: 0.05 }, fmt)).toBeUndefined(); // own key: their DataForSEO account paid
    expect(chargedPrice({ byo: false, chargedUsd: 0 }, fmt)).toBeUndefined(); // fixture or sample
    expect(chargedPrice({ byo: false, chargedUsd: null }, fmt)).toBeUndefined(); // a client role
    expect(chargedPrice(null, fmt)).toBeUndefined();
    const nd = cases[2]![1];
    for (const l of [{ byo: true, chargedUsd: 0 }, { byo: false, chargedUsd: 0 }]) {
      const staff = siteStateText(nd, enT, { country: "US", tc, price: chargedPrice(l, fmt) });
      expect(staff).not.toMatch(/cost|\$|charge/i);
      expect(staff).toBe(siteStateText(nd, enT, { country: "US" }));
    }
    expect(siteStateText(nd, enT, { country: "US", tc, price: chargedPrice({ byo: false, chargedUsd: 0.05 }, fmt) })).toContain("This check cost $0.05.");
    expect(siteStateText(nd, enT, { country: "US" })).not.toMatch(/cost|\$/); // a client never sees money
  });
  it("a running or failed newest check is told next to the last result, not instead of it", () => {
    expect(siteState(done, idle).map((x) => x.kind)).toEqual(["done"]);
    expect(siteState(done, { ...idle, pending: true }).map((x) => x.kind)).toEqual(["running"]);
    expect(siteState({ ...done, note: "partial", missing: ["top_pages"] }, { ...idle, failed: true }).map((x) => x.kind)).toEqual(["failed", "partial"]);
    expect(siteState(done, { pending: true, failed: true }).map((x) => x.kind)).toEqual(["running"]);
  });
});
