// Pure display helpers for /seo/sites. No React; unit tested.
import { enT, type Tr } from "./seo-keywords";

/** The sections of one saved site, in tab order. `tab=competitors` is the competitor websites (SEO6), `tab=rank` the rankings (SEO7). */
export const SITE_TABS = ["overview", "competitors", "rank"] as const;
export type SiteTab = (typeof SITE_TABS)[number];
/** An unknown or missing tab reads as the overview. */
export const siteTab = (v: string | undefined): SiteTab => ((SITE_TABS as readonly string[]).includes(v ?? "") ? (v as SiteTab) : "overview");

export function sitesHref(p: { ws?: string; site?: string; location?: string; website?: string; country?: string; tab?: string; gapSite?: string; gapShared?: string; all?: string } = {}): string {
  const q = new URLSearchParams();
  if (p.ws) q.set("ws", p.ws);
  if (p.site) q.set("site", p.site);
  if (p.location) q.set("location", p.location);
  if (p.website) q.set("website", p.website);
  if (p.country) q.set("country", p.country);
  if (p.tab) q.set("tab", p.tab);
  if (p.gapSite) q.set("gapSite", p.gapSite);
  if (p.gapShared) q.set("gapShared", p.gapShared);
  if (p.all) q.set("all", p.all);
  const s = q.toString();
  return s ? `/seo/sites?${s}` : "/seo/sites";
}

/** Platforms and link shorteners that are not the business's own site: one click would pay for the whole platform's data. */
export const NOT_A_SITE_HOSTS = [
  "facebook.com", "fb.com", "fb.me", "instagram.com", "x.com", "twitter.com", "linkedin.com", "youtube.com", "youtu.be", "tiktok.com",
  "pinterest.com", "linktr.ee", "bit.ly", "tinyurl.com", "wa.me", "t.me", "g.page", "business.site", "google.com", "yelp.com",
] as const;

/** The host of a location's website, for prefilling the form only (the server normalises it again). Garbage and NOT_A_SITE_HOSTS give "". */
export function hostFromWebsite(website: string | null | undefined): string {
  const raw = (website ?? "").trim();
  if (!raw) return "";
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    if (NOT_A_SITE_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return "";
    return host.includes(".") ? host : "";
  } catch {
    return "";
  }
}

/** A third-party URL as a link target: only a parseable http or https URL, otherwise null (render plain text). */
export function httpLink(url: string | null | undefined): URL | null {
  try {
    const u = new URL((url ?? "").trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

export type Bands = { top3: number; p4to10: number; p11to20: number; p21to100: number };
export const BAND_KEYS = ["top3", "p4to10", "p11to20", "p21to100"] as const;

/** The four position bands in order, each with its label and a whole-number share; the shares add up to 100 (or all 0). */
export function bandRows(bands: Bands, t: Tr = enT): { key: (typeof BAND_KEYS)[number]; label: string; count: number; share: number }[] {
  const total = BAND_KEYS.reduce((a, k) => a + bands[k], 0);
  const exact = BAND_KEYS.map((k) => (total === 0 ? 0 : (bands[k] / total) * 100));
  const shares = exact.map(Math.floor);
  // Largest remainder: hand the rounding left-over to the biggest fractions.
  let left = total === 0 ? 0 : 100 - shares.reduce((a, b) => a + b, 0);
  for (const i of [...exact.keys()].sort((a, b) => exact[b]! - Math.floor(exact[b]!) - (exact[a]! - Math.floor(exact[a]!)))) {
    if (left <= 0) break;
    shares[i]!++;
    left--;
  }
  return BAND_KEYS.map((key, i) => ({ key, label: t(`sites.band.${key}`), count: bands[key], share: shares[i]! }));
}

export type SiteState = { kind: "never" } | { kind: "running" } | { kind: "done" } | { kind: "no_data" } | { kind: "partial"; missing: string[] } | { kind: "failed" };

/** What to tell about a site, in order: a check running or the newest one failed (shown next to the last result, never instead of it), then what the last result is. */
export function siteState(latest: { note: string | null; missing: string[] } | null, o: { pending: boolean; failed: boolean }): SiteState[] {
  const out: SiteState[] = [];
  if (o.pending) out.push({ kind: "running" });
  else if (o.failed) out.push({ kind: "failed" });
  if (!latest) return out.length ? out : [{ kind: "never" }];
  if (latest.note === "no_data") out.push({ kind: "no_data" });
  else if (latest.note === "partial") out.push({ kind: "partial", missing: latest.missing });
  return out.length ? out : [{ kind: "done" }];
}

/** The price to tell staff about a finished check: only what the platform charged (not own-key, fixture or a role without money). */
export function chargedPrice(latest: { byo: boolean; chargedUsd: number | null } | null, format: (n: number) => string): string | undefined {
  return latest && !latest.byo && (latest.chargedUsd ?? 0) > 0 ? format(latest.chargedUsd!) : undefined;
}

/**
 * One plain sentence for a site's state, from the `seoKeywords` translator `t`. Staff pass `tc` (the `seoKeywordsCost`
 * translator) to add that nothing was charged; client roles never receive those strings.
 */
export function siteStateText(s: SiteState, t: Tr, o: { country: string; tc?: Tr | null; /** What the check cost, already formatted; staff only. */ price?: string }): string {
  switch (s.kind) {
    case "never":
      return t("sites.state.never");
    case "running":
      return t("sites.state.running");
    case "done":
      return "";
    case "no_data":
      return o.tc && o.price ? o.tc("sites.noData", { country: o.country, price: o.price }) : t("sites.state.noData", { country: o.country });
    case "partial":
      return t("sites.state.partial", { missing: s.missing.map((m) => t(`sites.missing.${m}`)).join(", ") });
    case "failed":
      return o.tc ? o.tc("sites.failed") : t("sites.state.failed");
  }
}
