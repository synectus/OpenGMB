import { GEOGRID_DEFAULTS, GEOGRID_SERP } from "./geogrid";

/**
 * SEO suite (SEO0 epic). External prices carry their source URL and the date they were read; logic never
 * holds a price literal. Our own choices are marked as such.
 */
export const SEO_PRICES = {
  labs: {
    /** DataForSEO Labs (Google), Live only: $0.012 per task + $0.00012 per returned item. */
    perTaskUsd: 0.012,
    perRowUsd: 0.00012,
    sourceUrl: "https://dataforseo.com/pricing/dataforseo-labs/dataforseo-google-api",
    verifiedOn: "2026-11-18",
  },
  googleAdsLive: {
    /** Keywords Data, Google Ads, Live: $0.09 per task, up to 1,000 keywords per task. */
    perTaskUsd: 0.09,
    maxKeywordsPerTask: 1000,
    /** "no more than 12 requests per minute per account using Google Ads Live endpoints" (docs). */
    perMinutePerAccount: 12,
    sourceUrl: "https://dataforseo.com/pricing/keywords-data/google-ads",
    docsUrl: "https://docs.dataforseo.com/v3/keywords_data/google_ads/search_volume/live/",
    verifiedOn: "2026-11-17",
  },
  serpLive: {
    /** Google Organic SERP API, Live mode: USD per SERP page of 10 results (depth above 10 adds one page per 10). */
    perPageUsd: 0.002,
    resultsPerPage: 10,
    /**
     * FX4: the Live results check sends resolve_poisoned_results, which "adds a fixed charge equivalent to one extra SERP page per task, whether or
     * not altered results are detected" (provider announcement 2026-11-17; task_post docs: "the cost of the task is increased by the price of one
     * SERP page"). The pricing page lists Live at $0.002 per SERP and each extra page at the same price (read 2026-11-22), so a check is
     * ceil(depth / 10) + this many pages: an upper bound, never an undercharge.
     */
    poisonedExtraPages: 1,
    poisonedSourceUrl: "https://docs.dataforseo.com/v3/serp/google/organic/task_post/",
    sourceUrl: "https://dataforseo.com/pricing/serp/google-organic-serp-api",
    docsUrl: "https://docs.dataforseo.com/v3/serp/google/organic/live/advanced/",
    verifiedOn: "2026-11-22",
  },
  /**
   * SEO18 business finder: Google Maps SERP, Live. "$0.002 per SERP (100 results)", and `depth` adds one base price per extra 100
   * results (pricing page, read 2026-12-21). The docs page for the Live advanced endpoint was read on the same day.
   */
  mapsLive: {
    perSerpUsd: 0.002,
    resultsPerSerp: 100,
    sourceUrl: "https://dataforseo.com/pricing/serp/google-maps-serp-api",
    docsUrl: "https://docs.dataforseo.com/v3/serp/google/maps/live/advanced/",
    verifiedOn: "2026-12-21",
  },
} as const;

export const SEO_ENDPOINTS = {
  mapsLive: "/v3/serp/google/maps/live/advanced",
  labsSuggestions: "/v3/dataforseo_labs/google/keyword_suggestions/live",
  labsIdeas: "/v3/dataforseo_labs/google/keyword_ideas/live",
  /** Labs Keyword Overview, Live; priced by the general Labs rule (SEO_PRICES.labs), verified 2026-11-13. */
  labsOverview: "/v3/dataforseo_labs/google/keyword_overview/live",
  serpLive: "/v3/serp/google/organic/live/advanced",
  adsSearchVolume: "/v3/keywords_data/google_ads/search_volume/live",
  /** Labs domain data, Live (SEO5). Priced by SEO_PRICES.labs: not on the pricing page's Exceptions list (read 2026-11-15). */
  labsDomainOverview: "/v3/dataforseo_labs/google/domain_rank_overview/live",
  labsRankedKeywords: "/v3/dataforseo_labs/google/ranked_keywords/live",
  labsRelevantPages: "/v3/dataforseo_labs/google/relevant_pages/live",
  /** Labs competitors and gap, Live (SEO6). Priced by SEO_PRICES.labs: not on the pricing page's Exceptions list (read 2026-11-18). */
  labsCompetitorsDomain: "/v3/dataforseo_labs/google/competitors_domain/live",
  labsDomainIntersection: "/v3/dataforseo_labs/google/domain_intersection/live",
  /** + lowercase ISO country code; free (Task 0 feasibility). */
  adsLocations: "/v3/keywords_data/google_ads/locations/",
  docsUrl: "https://docs.dataforseo.com/v3/dataforseo_labs/google/keyword_suggestions/live/",
  /** The date the four docs pages were read (SEO1 Task 0). */
  verifiedOn: "2026-11-13",
} as const;

/** Per provider call; the stale-run age below is derived from it. */
const PROVIDER_TIMEOUT_MS = 60_000;
/** The job waits at most this long for the next minute when the Ads allowance is full (a minute plus a margin). */
const ADS_SLOT_WAIT_MS = 61_000;

/** Our own choices. */
export const SEO_KEYWORDS = {
  defaultRows: 150,
  minRows: 20,
  maxRows: 300,
  /** A repeat of the same query inside this window reopens the stored result at $0. */
  cacheDays: 7,
  /** Platform-wide Google Ads Live calls per minute; under DataForSEO's 12. */
  adsCallsPerMinute: 10,
  /** Geotarget list refresh age, and the location types offered in the city picker. */
  registryMaxAgeDays: 30,
  cityTypes: ["City", "County", "Municipality", "DMA Region", "Region"],
  languageCode: "en",
  timeoutMs: PROVIDER_TIMEOUT_MS,
  /**
   * A run left `running` longer than this is claimed again by the job: the longest a live job can take is the three
   * provider calls (two Labs calls at once, then one Ads call), each up to timeoutMs, plus the 61 s wait for an Ads slot.
   */
  staleRunningMs: 3 * PROVIDER_TIMEOUT_MS + ADS_SLOT_WAIT_MS,
  /** The sweep fails a run still `queued` after this long (pg-boss gave up or the worker was down). */
  sweepQueuedAfterMs: 2 * 3_600_000,
  /** The sweep fails a run still `running` after this long (the job died while settling). */
  sweepRunningAfterMs: 30 * 60_000,
  /** Sweep schedule (UTC cron, every 10 minutes). */
  sweepCron: "*/10 * * * *",
} as const;

/** SEO2 keyword lists (our own choices). */
export const SEO_LISTS = { maxKeywords: 200, maxListsPerWorkspace: 50, cacheDays: 7 } as const;

/** SEO2 Google results view. Device matches K4 so the view agrees with tracked ranks. */
export const SEO_SERP = { depth: 10, device: GEOGRID_SERP.device, cacheHours: 24, historyShown: 20 } as const;

/** SEO2 paid runs (SERP view, list refresh). The stale age is two provider calls (Labs, then Ads) plus the wait for an Ads slot. */
export const SEO_RUNS = {
  staleRunningMs: 2 * PROVIDER_TIMEOUT_MS + ADS_SLOT_WAIT_MS,
  sweepQueuedAfterMs: 2 * 3_600_000,
  sweepRunningAfterMs: 30 * 60_000,
  sweepCron: "*/10 * * * *",
} as const;

/** SEO5 sites and domain overview (our own choices). Labs data is updated weekly (docs), hence 7 days. */
export const SEO_SITES = {
  maxSitesPerWorkspace: 50,
  rankedKeywordsLimit: 100,
  topPagesLimit: 50,
  cacheDays: 7,
  // A transient provider failure heals the next day, and a customer never pays twice in a day for the same incomplete result.
  partialCacheHours: 24,
  historyShown: 10,
  languageCode: "en",
} as const;

/** SEO7 site rank tracker (our choices unless a source is named). */
export const SEO_RANK = {
  maxKeywords: 100,
  maxKeywordChars: 80,
  schedules: ["daily", "weekly"] as const,
  historyDaysDefault: 30,
  historyDaysMax: 90,
  /** Checks a month used for the projection shown before a tracker is created or changed. */
  checksPerMonth: { daily: 30, weekly: 30 / 7 },
  queue: "geogrid.site-rank-run",
  /** A task `received` this long (from receivedAt) whose collect never completed is given up on, as a collect that fails on its final attempt is. */
  receivedGiveUpAfterMs: 24 * 60 * 60 * 1000,
  /** A check still running after this long has a stuck run (pg-boss gave up, or the worker died mid-submit); the sweep fails it at $0. */
  stuckCheckAfterMs: GEOGRID_DEFAULTS.giveUpTaskAfterMs + 60 * 60 * 1000,
  sov: {
    model: "inverse-position-v1",
    /** w(p) = 1/p for positions 1..20 (GEOGRID_SERP.depth); 0 below. Our model, not a measured click-through rate. */
    weights: [1, 0.5, 0.3333, 0.25, 0.2, 0.1667, 0.1429, 0.125, 0.1111, 0.1, 0.0909, 0.0833, 0.0769, 0.0714, 0.0667, 0.0625, 0.0588, 0.0556, 0.0526, 0.05],
    status: "our model",
    decidedBy: "SEO7 plan (no cited source)",
    decidedOn: "2026-11-18",
  },
  /**
   * City targeting: the SEO1 city list (Google Ads geotargets) was compared with the SERP location list on 2026-11-18.
   * 10 of 10 sample cities, and 64,484 of 64,513 City rows, have the same location_code and name in both, so the SERP
   * endpoint is sent location_code. Lists: cdn.dataforseo.com/v3/locations/locations_serp_google_2026_11_02.csv and
   * locations_kwrd_2026_11_02.csv.
   */
  location: {
    send: "location_code" as const,
    cityTypes: ["City"],
    verifiedOn: "2026-11-18",
    sourceUrl: "https://docs.dataforseo.com/v3/serp/google/locations/",
  },
} as const;

/** SEO6 competitor websites and keyword gap (our own choices). Cache windows are SEO_SITES.cacheDays / partialCacheHours. */
export const SEO_COMPETITORS = {
  maxPerSite: 5,
  suggestions: 10,
  gapRowsPerCall: 100,
  competitorTop: 10,
  rowsShown: 100,
} as const;

/** SEO4 service x city planner (our own choices). One Google Ads task per run; data is monthly, so 7 days matches SEO1 and SEO2. */
export const SEO_PLANNER = {
  maxServices: 20,
  maxCities: 10,
  serviceMinChars: 2,
  serviceMaxChars: 80,
  /** v1 keyword pattern: "{service} {city}", asked at the country. Part of the cache key. */
  pattern: "service_city",
  cacheDays: 7,
  historyShown: 10,
  languageCode: "en",
} as const;

/** SEO18 business finder (our own choices). One Maps SERP of up to `depth` results is one billed SERP while depth <= 100. */
export const SEO_BUSINESSES = {
  depth: 20,
  /** Same zoom as the rank grid (GEOGRID_DEFAULTS.mapsZoom): about 8 km around the point. */
  zoom: 13,
  /** A repeat of the same search inside this window reopens the stored result at $0. */
  cacheHours: 24,
  /** A search that found nothing is reopened for this long only (free either way; this keeps repeats from spending our platform cap). */
  emptyCacheHours: 1,
  historyShown: 10,
  languageCode: "en",
  timeoutMs: 20_000,
} as const;

/**
 * SEO17 IndexNow. External facts carry their source and the date they were read; the rest are our own choices.
 * Read 2026-12-21: key 8 to 128 characters (a-z, A-Z, 0-9, dash); key file `https://<host>/<key>.txt` holding only the key (UTF-8);
 * POST JSON {host, key, keyLocation?, urlList}; up to 10,000 URLs per post; URLs must belong to the host (else 422);
 * 200 OK, 202 Accepted (key validation pending), 400 bad request, 403 key invalid (key file or key not found),
 * 422 URLs not of the host or key not matching the schema, 429 too many requests. A submission to one engine is shared with all
 * IndexNow engines (FAQ). 429: pause and retry after Retry-After. A 200 means received, not indexed.
 */
export const SEO_INDEXNOW = {
  docsUrl: "https://www.indexnow.org/documentation",
  faqUrl: "https://www.indexnow.org/faq",
  verifiedOn: "2026-12-21",
  endpoint: "https://api.indexnow.org/indexnow",
  maxUrlsPerPost: 10_000,
  keyMinLength: 8,
  keyMaxLength: 128,
  /** Our choices. */
  generatedKeyLength: 32,
  /**
   * The same site is not submitted again inside this window. Our own choice: the FAQ says "avoid submitting the same URL many times a day"
   * and gives 5 minutes as advice for resubmitting the same URL, and does not publish limits. 60 seconds is per SITE (not per URL) and only stops
   * a loop or a double click; different pages of one site are a different matter from the same URL, and the person is told to send only pages
   * that changed. Raise it if engines start answering 429.
   */
  minSecondsBetweenSubmits: 60,
  /** One key file request or one post, per hop. */
  timeoutMs: 5_000,
  /** The whole submit call, across hosts: a host not started when it is spent is reported as too slow. */
  deadlineMs: 25_000,
  maxRedirects: 1,
  /** The key file holds only the key; anything bigger is not a key file. */
  keyFileMaxBytes: 4_096,
  /** Hosts sent per call: each costs a key file check and a post, and the call runs in one transaction. */
  maxHostsPerCall: 5,
  userAgent: "OpenGMB-IndexNow/1.0 (checks the key file the site owner placed, then notifies search engines of changed pages)",
} as const;
