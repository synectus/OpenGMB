import { DATAFORSEO_ENDPOINTS, DFS_ERROR_CLASSES } from "../../config/geogrid";
import { SEO_ENDPOINTS, SEO_KEYWORDS, SEO_PRICES } from "../../config/seo";
import { DfsAccountError, DfsHttpError, DfsRetryableError } from "../../geogrid/drivers/errors";
import { dataForSeoBaseUrl, platformDataForSeoCredentials } from "../../geogrid/drivers/source";
import type { DfsCredentials } from "../../geogrid/drivers/fixtures";
import type { LabsItem } from "../ported/openseo/labs-items";
import { parseSerpTaskGet } from "../../geogrid/drivers/dataforseo";
import { serpLivePages } from "../runs/estimate";
import { fixtureGotoConvert, serpFixtureItems, type DfsTaskGetResponse } from "../../geogrid/drivers/fixtures";
import type { RankedResult } from "../../geogrid/drivers/types";
import { fixtureDomainOverview, fixtureRankedKeywords, fixtureRelevantPages } from "../sites/fixtures";
import { fixtureCompetitorsDomain, fixtureDomainIntersection } from "../competitors/fixtures";
import { fixtureAdsItem, fixtureGeoRows, fixtureLabsItem, fixtureLabsItems, type AdsItem, type GeoRow } from "./fixtures";
import { dfsBodyCode, dfsPayer, reportDfsFailure } from "../../geogrid/drivers/failure";

export type { AdsItem, GeoRow };
/** One `maps_search` item of the Maps SERP (https://docs.dataforseo.com/v3/serp/google/maps/live/advanced/), the fields SEO18 reads. */
export type MapsListing = {
  title?: string | null;
  place_id?: string | null;
  address?: string | null;
  category?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  rating?: { value?: number | null; votes_count?: number | null } | null;
};
export type LabsKind = "suggestions" | "ideas";
/** A task DataForSEO answered with an error code we do not classify (not an account or retryable one). */
export class DfsTaskError extends Error {
  constructor(readonly code: number, message: string) {
    super(`DataForSEO task ${code} ${message}`.trim());
    this.name = "DfsTaskError";
  }
}

export type KeywordTransport = {
  /** True for the offline transport: its data is sample data and must never be stored as the real thing. */
  fixture?: boolean;
  labs(kind: LabsKind, q: { seed: string; locationCode: number; languageCode: string; limit: number }): Promise<{ items: LabsItem[]; costUsd: number }>;
  /** One location: a city geotarget name (SEO1, SEO2) or a country location code (SEO4). */
  adsVolume(q: { keywords: string[]; languageCode: string } & ({ locationName: string; locationCode?: never } | { locationCode: number; locationName?: never })): Promise<{ items: AdsItem[]; costUsd: number }>;
  adsLocations(countryIso: string): Promise<GeoRow[]>;
};

/** SEO2: the keyword transport plus the two calls the paid runs add. */
export type SeoRunTransport = KeywordTransport & {
  labsOverview(q: { keywords: string[]; locationCode: number; languageCode: string }): Promise<{ items: LabsItem[]; costUsd: number }>;
  /** One Google results page (Live). `locationCoordinate` ("lat,lng,radius") wins over `locationCode`. `target` is read by the offline transport only. */
  serpLive(q: {
    keyword: string;
    locationCode: number;
    locationCoordinate: string | null;
    languageCode: string;
    device: string;
    depth: number;
    target?: { name: string; domain: string | null };
  }): Promise<{ results: RankedResult[]; costUsd: number }>;
  /** SEO18: one Google Maps results page (Live) around a point: the businesses with their place ids and coordinates. */
  mapsLive(q: { keyword: string; lat: number; lng: number; zoom: number; languageCode: string; depth: number; timeoutMs?: number }): Promise<{ items: MapsListing[]; costUsd: number }>;
  /** FX4: the provider's free goto_url_converter (see DataForSeoTransport.gotoConvert). Left out by a transport that must not call it. */
  gotoConvert?(urls: string[]): Promise<{ result: unknown; costUsd?: number }>;
  /** One Labs Live call about a domain (SEO5). Never asks for clickstream data (it doubles the price). */
  labsDomain(kind: LabsDomainKind, q: LabsDomainQuery): Promise<{ result: unknown; costUsd: number }>;
  /** SEO6: Labs competitors_domain, Live. `result` is `tasks[0].result[0]`, parsed by seo/competitors/map.ts. */
  labsCompetitors(q: LabsCompetitorsQuery): Promise<{ result: unknown; costUsd: number }>;
  /** SEO6: Labs domain_intersection, Live (two domains per call). */
  labsIntersection(q: LabsIntersectionQuery): Promise<{ result: unknown; costUsd: number }>;
};

export type LabsCompetitorsQuery = { target: string; locationCode: number; languageCode: string; limit: number; orderBy: string[] };
export type LabsIntersectionQuery = { target1: string; target2: string; intersections: boolean; filters: unknown[]; locationCode: number; languageCode: string; limit: number; orderBy: string[] };

/** The three Labs domain answers (SEO5): `result` is `tasks[0].result[0]`, parsed by seo/sites/map.ts. */
export type LabsDomainKind = "overview" | "ranked_keywords" | "relevant_pages";
export type LabsDomainQuery = { target: string; locationCode: number; languageCode: string; limit: number; orderBy?: string[] };

const OK = 20000;

type Envelope = {
  status_code?: number;
  status_message?: string;
  tasks?: { status_code?: number; status_message?: string; cost?: number; result?: unknown[] | null }[];
};

/** Live transport on our DataForSEO key. Credentials never reach a message or a log. */
export function liveKeywordTransport(opts: { fetch?: typeof fetch; credentials?: () => Promise<DfsCredentials | null> } = {}): SeoRunTransport {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const credentials = opts.credentials ?? platformDataForSeoCredentials;
  const payer = dfsPayer(credentials);

  async function call(path: string, body: unknown | null, timeoutMs: number = SEO_KEYWORDS.timeoutMs): Promise<{ task: NonNullable<Envelope["tasks"]>[number]; cost: number | null }> {
    const creds = await credentials();
    if (!creds) throw new Error("DataForSEO login and password are not set");
    const res = await doFetch(`${dataForSeoBaseUrl()}${path}`, {
      method: body === null ? "GET" : "POST",
      headers: { authorization: `Basic ${Buffer.from(`${creds.login}:${creds.password}`).toString("base64")}`, "content-type": "application/json" },
      ...(body === null ? {} : { body: JSON.stringify([body]) }),
      signal: AbortSignal.timeout(timeoutMs),
    }).catch((e: unknown) => {
      reportDfsFailure("keywords", payer, 0);
      throw e;
    });
    const json = (await res.json().catch(() => null)) as Envelope | null;
    reportDfsFailure("keywords", payer, res.status, dfsBodyCode(json));
    if (res.status === 401 || res.status === 402) throw new DfsAccountError(res.status, json?.status_message ?? "");
    if (!res.ok) throw new DfsHttpError(res.status);
    const code = json?.status_code;
    if (typeof code === "number" && (DFS_ERROR_CLASSES.account as readonly number[]).includes(code)) throw new DfsAccountError(code, json?.status_message ?? "");
    if (typeof code === "number" && (DFS_ERROR_CLASSES.retryable as readonly number[]).includes(code)) throw new DfsRetryableError(code, json?.status_message ?? "");
    const task = json?.tasks?.[0];
    const tcode = task?.status_code;
    if (typeof tcode === "number" && (DFS_ERROR_CLASSES.account as readonly number[]).includes(tcode)) throw new DfsAccountError(tcode, task?.status_message ?? "");
    if (typeof tcode === "number" && (DFS_ERROR_CLASSES.retryable as readonly number[]).includes(tcode)) throw new DfsRetryableError(tcode, task?.status_message ?? "");
    // Anything but a clean 20000 is a failure, never an empty success.
    if (!task || tcode !== OK) throw new DfsTaskError(typeof tcode === "number" ? tcode : 0, task?.status_message ?? "no task in the answer");
    return { task, cost: typeof task.cost === "number" ? task.cost : null };
  }

  return {
    async labs(kind, q) {
      const common = { location_code: q.locationCode, language_code: q.languageCode, limit: q.limit, include_serp_info: false, include_clickstream_data: false };
      const { task, cost } =
        kind === "suggestions"
          ? await call(SEO_ENDPOINTS.labsSuggestions, { keyword: q.seed, ...common, include_seed_keyword: true })
          : await call(SEO_ENDPOINTS.labsIdeas, { keywords: [q.seed], ...common });
      const first = task?.result?.[0] as { items?: LabsItem[] | null; seed_keyword_data?: LabsItem | null } | undefined;
      const items = [...(kind === "suggestions" && first?.seed_keyword_data ? [first.seed_keyword_data] : []), ...(first?.items ?? [])];
      // No reported cost: count the configured price so platform-cap accounting is never skipped.
      return { items, costUsd: cost ?? SEO_PRICES.labs.perTaskUsd + items.length * SEO_PRICES.labs.perRowUsd };
    },
    async adsVolume(q) {
      const { task, cost } = await call(SEO_ENDPOINTS.adsSearchVolume, { keywords: q.keywords, ...(q.locationCode !== undefined ? { location_code: q.locationCode } : { location_name: q.locationName }), language_code: q.languageCode });
      return { items: (task.result ?? []) as AdsItem[], costUsd: cost ?? SEO_PRICES.googleAdsLive.perTaskUsd };
    },
    async labsOverview(q) {
      const { task, cost } = await call(SEO_ENDPOINTS.labsOverview, {
        keywords: q.keywords,
        location_code: q.locationCode,
        language_code: q.languageCode,
        include_serp_info: false,
        include_clickstream_data: false,
      });
      const first = task?.result?.[0] as { items?: LabsItem[] | null } | undefined;
      const items = first?.items ?? [];
      return { items, costUsd: cost ?? SEO_PRICES.labs.perTaskUsd + items.length * SEO_PRICES.labs.perRowUsd };
    },
    async serpLive(q) {
      const { task, cost } = await call(SEO_ENDPOINTS.serpLive, {
        keyword: q.keyword,
        ...(q.locationCoordinate ? { location_coordinate: q.locationCoordinate } : { location_code: q.locationCode }),
        language_code: q.languageCode,
        device: q.device,
        depth: q.depth,
        // FX4: Google serves scrapers altered ("poisoned") pages that leave out sites that really rank; the provider repairs them for one more page.
        resolve_poisoned_results: true,
      });
      // call() has checked the task code is 20000; parseSerpTaskGet reads the same envelope as the rank tracker's task_get.
      const results = parseSerpTaskGet({ tasks: [{ id: "live", status_code: OK, status_message: "Ok.", cost: cost ?? 0, result: task.result as never }] } as unknown as DfsTaskGetResponse);
      // No reported cost: count the configured price (per page of 10) so platform-cap accounting is never skipped.
      return { results, costUsd: cost ?? SEO_PRICES.serpLive.perPageUsd * serpLivePages(q.depth) };
    },
    async mapsLive(q) {
      const { task, cost } = await call(SEO_ENDPOINTS.mapsLive, {
        keyword: q.keyword,
        location_coordinate: `${q.lat.toFixed(7)},${q.lng.toFixed(7)},${q.zoom}z`,
        language_code: q.languageCode,
        depth: q.depth,
        search_this_area: false,
      }, q.timeoutMs);
      const items = ((task.result?.[0] as { items?: (MapsListing & { type?: string })[] } | undefined)?.items ?? []).filter((i) => i.type === "maps_search");
      // No reported cost: count the configured price (per 100 results) so platform-cap accounting is never skipped.
      return { items, costUsd: cost ?? SEO_PRICES.mapsLive.perSerpUsd * Math.ceil(q.depth / SEO_PRICES.mapsLive.resultsPerSerp) };
    },
    async gotoConvert(urls) {
      // Free, one call, no retry, a short timeout of its own (FX4).
      const { gotoConverter } = DATAFORSEO_ENDPOINTS;
      const { task, cost } = await call(gotoConverter.path, { goto_urls: urls }, Math.min(SEO_KEYWORDS.timeoutMs, gotoConverter.timeoutMs));
      return { result: task.result, costUsd: cost ?? 0 };
    },
    async labsDomain(kind, q) {
      const path = kind === "overview" ? SEO_ENDPOINTS.labsDomainOverview : kind === "ranked_keywords" ? SEO_ENDPOINTS.labsRankedKeywords : SEO_ENDPOINTS.labsRelevantPages;
      const { task, cost } = await call(path, {
        target: q.target,
        location_code: q.locationCode,
        language_code: q.languageCode,
        limit: q.limit,
        ...(kind === "overview" ? {} : { item_types: ["organic"] }),
        ...(q.orderBy ? { order_by: q.orderBy } : {}),
      });
      const result = task.result?.[0] ?? null;
      const count = Array.isArray((result as { items?: unknown[] } | null)?.items) ? (result as { items: unknown[] }).items.length : 0;
      // No reported cost: count the configured price so platform-cap accounting is never skipped.
      return { result, costUsd: cost ?? SEO_PRICES.labs.perTaskUsd + count * SEO_PRICES.labs.perRowUsd };
    },
    async labsCompetitors(q) {
      const { task, cost } = await call(SEO_ENDPOINTS.labsCompetitorsDomain, {
        target: q.target,
        location_code: q.locationCode,
        language_code: q.languageCode,
        item_types: ["organic"],
        exclude_top_domains: true,
        limit: q.limit,
        order_by: q.orderBy,
      });
      const result = task.result?.[0] ?? null;
      const count = Array.isArray((result as { items?: unknown[] } | null)?.items) ? (result as { items: unknown[] }).items.length : 0;
      return { result, costUsd: cost ?? SEO_PRICES.labs.perTaskUsd + count * SEO_PRICES.labs.perRowUsd };
    },
    async labsIntersection(q) {
      const { task, cost } = await call(SEO_ENDPOINTS.labsDomainIntersection, {
        target1: q.target1,
        target2: q.target2,
        location_code: q.locationCode,
        language_code: q.languageCode,
        intersections: q.intersections,
        item_types: ["organic"],
        filters: q.filters,
        limit: q.limit,
        order_by: q.orderBy,
      });
      const result = task.result?.[0] ?? null;
      const count = Array.isArray((result as { items?: unknown[] } | null)?.items) ? (result as { items: unknown[] }).items.length : 0;
      return { result, costUsd: cost ?? SEO_PRICES.labs.perTaskUsd + count * SEO_PRICES.labs.perRowUsd };
    },
    async adsLocations(countryIso) {
      const { task } = await call(`${SEO_ENDPOINTS.adsLocations}${countryIso.toLowerCase()}`, null);
      return (task.result ?? []) as GeoRow[];
    },
  };
}

/** Offline transport (no key set, and every test): documented shapes, every cost 0. */
export function fixtureKeywordTransport(): SeoRunTransport {
  return {
    fixture: true,
    gotoConvert: fixtureGotoConvert,
    async labs(kind, q) {
      const { seed, items } = fixtureLabsItems(kind, q.seed, q.limit);
      return { items: [...(seed ? [seed] : []), ...items], costUsd: 0 };
    },
    async adsVolume(q) {
      return { items: q.keywords.map((k) => fixtureAdsItem(k, q.locationName ?? String(q.locationCode))), costUsd: 0 };
    },
    async labsOverview(q) {
      return { items: q.keywords.map(fixtureLabsItem), costUsd: 0 };
    },
    async serpLive(q) {
      const items = serpFixtureItems({ keyword: q.keyword, target: { name: q.target?.name ?? "Sample Plumbing Co", placeId: null, domain: q.target?.domain ?? null } });
      return { results: parseSerpTaskGet({ tasks: [{ id: "fixture", status_code: OK, status_message: "Ok.", cost: 0, result: [{ keyword: q.keyword, type: "organic", items_count: items.length, items }] }] } as unknown as DfsTaskGetResponse), costUsd: 0 };
    },
    async mapsLive(q) {
      const names = ["Smile Dental Care", "Bright Dentists", "Family Dental Studio", "City Dental Clinic"];
      return {
        items: names.map((n, i) => ({
          title: `${n} (sample)`,
          place_id: `ChIJfixture${String(i + 1).padStart(14, "0")}`,
          address: `${100 + i} Sample Street`,
          category: "Business",
          latitude: q.lat + i * 0.002,
          longitude: q.lng - i * 0.002,
          rating: { value: 4.2 + i / 10, votes_count: 20 + i * 15 },
        })),
        costUsd: 0,
      };
    },
    async labsDomain(kind, q) {
      const result = kind === "overview" ? fixtureDomainOverview() : kind === "ranked_keywords" ? fixtureRankedKeywords(q.target, q.limit) : fixtureRelevantPages(q.target, q.limit);
      return { result, costUsd: 0 };
    },
    async labsCompetitors(q) {
      return { result: fixtureCompetitorsDomain(q.target, q.limit), costUsd: 0 };
    },
    async labsIntersection(q) {
      return { result: fixtureDomainIntersection(q), costUsd: 0 };
    },
    async adsLocations(countryIso) {
      return fixtureGeoRows(countryIso);
    },
  };
}
