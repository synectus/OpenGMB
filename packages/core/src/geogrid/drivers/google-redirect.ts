import { normalizeSiteDomain } from "../../seo/sites/domain";

/**
 * Version of what parseSerpTaskGet produces (the parsed shape and the rules that decide which site a result is credited to).
 * It is part of the live results cache key (serpCacheKey): RAISE IT whenever the parsed shape or the crediting rules change,
 * so results stored by an older parser are never served from the 24 hour cache. 2 = FX3 (redirect-wrapped links unwrapped). 3 = FX4 (links resolved by the goto converter; the Live check repairs altered pages).
 */
export const SERP_PARSER_VERSION = 3;

const GOOGLE_HOST = /^(www\.)?google\.((com?|org)\.)?[a-z]{2,3}$/;

/**
 * Google wraps many result links in a redirect, https://www.google.com/goto?url=... (host google.<tld>, with or
 * without www, path exactly /goto). DataForSEO then reports the item with domain "google.com" and the wrapped url;
 * the real site is only in the item's breadcrumb, for example "https://www.example.com › blog".
 */
export function isGoogleRedirect(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.pathname === "/goto" && GOOGLE_HOST.test(u.hostname);
  } catch {
    return false;
  }
}

/**
 * The site named by a breadcrumb's first segment: an http(s) URL, or a bare host ("example.com", "www.example.com › about": no
 * spaces, at least one dot, a valid site name). Lower case, no leading www. Anything else ("230+ comments", "Reddit · r/seo") is text: null.
 */
export function breadcrumbHost(breadcrumb: string | null | undefined): string | null {
  const first = breadcrumb?.split("›")[0]?.trim();
  if (!first) return null;
  if (/^https?:\/\//i.test(first)) {
    try {
      return new URL(first).hostname.toLowerCase().replace(/^www\./, "") || null;
    } catch {
      return null;
    }
  }
  if (/\s/.test(first) || !first.includes(".") || first.includes("/")) return null;
  const site = normalizeSiteDomain(first);
  return site.ok ? site.domain : null;
}

/** The domain to credit an item with: the real site for a wrapped link (null when unknown, never google.com), the provider's domain otherwise. */
export function itemDomain(item: { domain?: string | null; url?: string | null; breadcrumb?: string | null }): string | null {
  return isGoogleRedirect(item.url) ? breadcrumbHost(item.breadcrumb) : (item.domain ?? null);
}

/**
 * One log line for a collected organic rank task. No customer text (no keyword, no domain): only counts, so production can
 * show whether redirect-wrapped links and poisoned-page repairs happen and whether the target was found.
 */
export function organicCollectLine(
  runId: string,
  results: { kind?: string; domain?: string | null; wrapped?: true; fromWeb?: true; gotoAsked?: true; gotoResolved?: true }[],
  targetFound: boolean,
  scope: "geogrid" | "seo-runs" = "geogrid",
): string {
  const organic = results.filter((r) => r.kind === "organic");
  return `[${scope}] run ${runId} organic_collected items=${organic.length} wrapped=${organic.filter((r) => r.wrapped).length} no_domain=${organic.filter((r) => !r.domain).length} google_domain=${organic.filter((r) => isGoogleHost(r.domain)).length} goto_asked=${organic.filter((r) => r.gotoAsked).length} goto_resolved=${organic.filter((r) => r.gotoResolved).length} target_found=${targetFound} from_web=${organic.filter((r) => r.fromWeb).length}`;
}

/** A ranking page to show or return: a stored redirect link (rows saved before FX3) is not a page, so it is hidden. */
export function shownPageUrl(url: string | null | undefined): string | null {
  return url && !isGoogleRedirect(url) ? url : null;
}

/** google.<tld> or www.google.<tld>: a domain that is still Google's own after parsing, so another wrapper form is visible in the logs. */
export function isGoogleHost(domain: string | null | undefined): boolean {
  return !!domain && GOOGLE_HOST.test(domain);
}
