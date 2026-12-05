import { DATAFORSEO_ENDPOINTS } from "../../config/geogrid";
import { DfsAccountError, DfsHttpError, DfsRetryableError } from "./errors";
import { isGoogleHost } from "./google-redirect";
import type { RankedResult } from "./types";

/**
 * FX4: Google wraps result links in google.com/goto redirects that the provider cannot always unwrap on High priority and Live.
 * The provider's free goto_url_converter turns them into the real page. We ask for it once per collected result (never on the
 * provider task, so it adds no wait there), outside any database transaction. Whatever goes wrong, the result stays exactly as the
 * breadcrumb unwrapping left it: this module never throws.
 */
const { maxLinks, breakerFailures, breakerMinutes } = DATAFORSEO_ENDPOINTS.gotoConverter;
export const GOTO_CONVERTER_MAX_LINKS = maxLinks;

/** One converter call: the raw `result` of the answer and the cost the provider reported (it should be 0). */
export type GotoConvertCall = (urls: string[]) => Promise<{ result: unknown; costUsd?: number }>;

export type GotoFailure = "timeout" | "http" | "account" | "malformed" | "error";

const failureOf = (e: unknown): GotoFailure => {
  if (e instanceof DfsAccountError) return "account";
  if (e instanceof DfsHttpError || e instanceof DfsRetryableError) return "http";
  const name = e instanceof Error ? e.name : "";
  return name === "TimeoutError" || name === "AbortError" ? "timeout" : "error";
};

/** Google's own redirect and cache forms: a link that still goes through Google, or a cached copy, is not the page. Real Google-owned sites are pages. */
function isGoogleRedirectOrCache(u: URL): boolean {
  const host = u.hostname.toLowerCase();
  if (host === "webcache.googleusercontent.com" || host.endsWith(".cdn.ampproject.org")) return true;
  // Every page on a bare google.<tld> host (with or without www.) is Google's own result machinery, whatever the path: its real sites live on subdomains.
  if (isGoogleHost(host)) return true;
  return /^translate\.google\.((com?|org)\.)?[a-z]{2,3}$/.test(host);
}

/** The page of a resolved link: http(s) only, Google's srsltid tracking parameter removed, never a Google redirect or cache form. Null when not usable. */
export function realPage(url: unknown): { url: string; domain: string } | null {
  if (typeof url !== "string") return null;
  try {
    const u = new URL(url.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    if (!host || isGoogleRedirectOrCache(u)) return null;
    u.searchParams.delete("srsltid");
    return { url: u.toString(), domain: host };
  } catch {
    return null;
  }
}

/**
 * In-process circuit breaker: after `breakerFailures` failed or timed-out calls in a row the converter is skipped for `breakerMinutes`, then one
 * call is tried again (half-open); a success closes it. Per worker process, no persistence. Logs one line when it opens and one when it closes.
 */
export function createGotoBreaker(now: () => number = Date.now) {
  let failures = 0;
  let openUntil = 0;
  let wasOpen = false;
  return {
    allow: () => now() >= openUntil,
    /** Tests only: forget every failure. */
    reset() {
      failures = 0;
      openUntil = 0;
      wasOpen = false;
    },
    record(ok: boolean, scope: "geogrid" | "seo-runs") {
      if (ok) {
        failures = 0;
        if (wasOpen) console.log(`[${scope}] goto_converter_breaker state=closed`);
        wasOpen = false;
        openUntil = 0;
        return;
      }
      failures++;
      if (failures >= breakerFailures) {
        openUntil = now() + breakerMinutes * 60_000;
        wasOpen = true;
        console.log(`[${scope}] goto_converter_breaker state=open failures=${failures} minutes=${breakerMinutes}`);
      }
    },
  };
}
const defaultBreaker = createGotoBreaker();
/** Tests only: the worker-wide breaker is shared by every test of a file, so a test that wants a closed breaker resets it. */
export const resetGotoBreakerForTests = () => defaultBreaker.reset();

/** Ask once for these links (at most the limit; the rest are not asked). Answers are matched by their `goto` key, never by position. */
export async function resolveGotoUrls(
  call: GotoConvertCall,
  urls: string[],
): Promise<{ pages: Map<string, { url: string; domain: string }>; failure: GotoFailure | null; costUsd: number }> {
  const pages = new Map<string, { url: string; domain: string }>();
  const asked = [...new Set(urls)].slice(0, maxLinks);
  if (asked.length === 0) return { pages, failure: null, costUsd: 0 };
  let answer: { result: unknown; costUsd?: number };
  try {
    answer = await call(asked);
  } catch (e) {
    return { pages, failure: failureOf(e), costUsd: 0 };
  }
  const costUsd = typeof answer.costUsd === "number" ? answer.costUsd : 0;
  if (!Array.isArray(answer.result)) return { pages, failure: "malformed", costUsd };
  const wanted = new Set(asked);
  for (const row of answer.result as unknown[]) {
    if (!row || typeof row !== "object") continue;
    const { goto, url } = row as { goto?: unknown; url?: unknown };
    if (typeof goto !== "string" || !wanted.has(goto)) continue;
    const page = realPage(url);
    if (page) pages.set(goto, page);
  }
  return { pages, failure: null, costUsd };
}

/** The line written when the converter fails: kind and count only, no customer text. */
export const gotoFailureLine = (scope: "geogrid" | "seo-runs", failure: GotoFailure, asked: number) =>
  `[${scope}] goto_converter_failed kind=${failure} asked=${asked}`;

/**
 * Resolve the wrapped links of parsed results (organic and local pack) with one converter call. Items it resolved get the real page
 * as `url` and its host as `domain` (this beats the breadcrumb guess); every other item keeps what the parser gave it. The internal
 * `wrappedUrl` is always removed before anything is stored. `call` undefined (fixture-less transport, sandbox) asks nothing.
 */
export async function resolveWrappedResults(
  results: RankedResult[],
  call: GotoConvertCall | undefined,
  scope: "geogrid" | "seo-runs",
  opts: { enabled?: boolean; breaker?: ReturnType<typeof createGotoBreaker> } = {},
): Promise<RankedResult[]> {
  const breaker = opts.breaker ?? defaultBreaker;
  const strip = (r: RankedResult): RankedResult => {
    const rest = { ...r };
    delete rest.wrappedUrl;
    return rest;
  };
  const wrapped = results.filter((r) => r.wrappedUrl);
  // Off (switch), no converter, nothing wrapped, or the breaker is open: nothing is asked and the result is the breadcrumb result.
  if (!(opts.enabled ?? DATAFORSEO_ENDPOINTS.gotoConverter.enabled) || !call || wrapped.length === 0 || !breaker.allow()) return results.map(strip);
  const { pages, failure, costUsd } = await resolveGotoUrls(call, wrapped.map((r) => r.wrappedUrl!));
  // An account error (bad key of one organization) says nothing about the endpoint: it is neither a failure nor a success for the shared breaker.
  if (failure !== "account") breaker.record(failure === null, scope);
  if (failure) console.log(gotoFailureLine(scope, failure, Math.min(wrapped.length, maxLinks)));
  if (costUsd > 0) console.log(`[${scope}] goto_converter_reported_cost cost_usd=${costUsd}`); // the converter is documented as free: surface any charge
  const asked = new Set(wrapped.slice(0, maxLinks).map((r) => r.wrappedUrl!));
  return results.map((r) => {
    if (!r.wrappedUrl) return strip(r);
    const page = pages.get(r.wrappedUrl);
    const base = strip(r);
    const flagged = asked.has(r.wrappedUrl) ? { ...base, gotoAsked: true as const } : base;
    // The breadcrumb's site stays the domain (an undocumented endpoint may answer another host: m., a country redirect, a cache); the
    // converter's host fills in only when the breadcrumb named none. The converter's page is always the url.
    return page ? { ...flagged, url: page.url, domain: r.domain ?? page.domain, gotoResolved: true as const } : flagged;
  });
}
