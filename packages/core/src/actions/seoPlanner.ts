import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { dfsGeoLocations, locations, profileSnapshots, seoRuns, type Db, type Tx } from "@opengmb/db";
import { AccessError, authorize, type Actor } from "../actor";
import { DFS_COUNTRY_LOCATIONS } from "../config/dfs-locations";
import { SEO_KEYWORDS, SEO_PLANNER, SEO_PRICES, SEO_RUNS } from "../config/seo";
import { CoreError } from "../errors";
import { orgDfsMode, type RankSource } from "../geogrid/drivers/source";
import { enqueueJob } from "../jobs";
import { roleHasPermission } from "../permissions";
import { defineAction } from "../registry";
import { assertCountry } from "../seo/keywords/cities";
import { normalizeSeed } from "../seo/keywords/estimate";
import { fixtureGeoRows } from "../seo/keywords/fixtures";
import { adsKey, cityPlainName, plannerSelection, reflectRequest, type PlannerCell, type PlannerResult } from "../seo/planner/cells";
import { matchServiceAreas } from "../seo/planner/match";
import { plannerSeeds } from "../seo/planner/seeds";
import { plannerCacheKey, plannerEstimateUsd } from "../seo/runs/estimate";
import { SEO_RUNS_QUEUE } from "../seo/runs/run";
import { priceInfo, priceLine, priceOf, priceOut, reserveSpend } from "../seo/runs/shared";

const COUNTRIES = Object.keys(DFS_COUNTRY_LOCATIONS.codes) as [string, ...string[]];
type LocationRow = typeof locations.$inferSelect;
type RunRow = typeof seoRuns.$inferSelect;

/** A location of this organization, with the caller's permission checked for its workspace. */
async function loadLocation(db: Tx | Db, actor: Actor, locationId: string, permission: "geogrid:read" | "geogrid:manage"): Promise<LocationRow> {
  const [l] = await db.select().from(locations).where(and(eq(locations.id, locationId), eq(locations.orgId, actor.orgId)));
  if (!l) throw new AccessError("NOT_FOUND", "Location not found", { reason: "not_found_in_workspace", resource: "location" });
  authorize(actor, permission, { workspaceId: l.workspaceId });
  return l;
}

/**
 * A stored result that makes a repeat free: a `done` run (note null, or no_data: a paid answer with no numbers) inside the cache window,
 * or one still in flight. Matched by cache key, organization, location and data source.
 */
async function findCached(tx: Tx | Db, orgId: string, locationId: string, key: string, now: Date, source: RankSource) {
  const since = new Date(now.getTime() - SEO_PLANNER.cacheDays * 86_400_000);
  const inFlightSince = new Date(now.getTime() - SEO_RUNS.sweepQueuedAfterMs);
  const candidates = await tx
    .select({ id: seoRuns.id, status: seoRuns.status, createdAt: seoRuns.createdAt, note: seoRuns.note })
    .from(seoRuns)
    .where(and(eq(seoRuns.orgId, orgId), eq(seoRuns.locationId, locationId), eq(seoRuns.kind, "planner"), eq(seoRuns.cacheKey, key), inArray(seoRuns.status, ["done", "queued", "running"]), eq(seoRuns.dataSource, source), gte(seoRuns.createdAt, since)))
    .orderBy(desc(seoRuns.createdAt))
    .limit(10);
  return candidates.find((c) => (c.status === "done" ? c.note === null || c.note === "no_data" : c.createdAt >= inFlightSince)) ?? null;
}

const keyOf = (loc: LocationRow, countryIso: string, keywords: string[]) =>
  plannerCacheKey({ workspaceId: loc.workspaceId, locationId: loc.id, countryIso, languageCode: SEO_PLANNER.languageCode, keywords: keywords.map(adsKey).sort() });

const cellOut = z.object({
  service: z.string(),
  city: z.string(),
  keyword: z.string(),
  sent: z.boolean(),
  volume: z.number().nullable(),
  cpc: z.number().nullable(),
  competition: z.enum(["LOW", "MEDIUM", "HIGH"]).nullable(),
  trend: z.array(z.number()),
});
const selectionOut = z.object({ services: z.array(z.string()), cities: z.array(z.string()), keywords: z.array(z.string()), cells: z.array(cellOut) });
const runStatus = z.enum(["queued", "running", "done", "failed"]);
const historyOut = z.object({
  runId: z.string(),
  status: runStatus,
  note: z.string().nullable(),
  error: z.string().nullable(),
  createdAt: z.string(),
  completedAt: z.string().nullable(),
  /** Null unless the role has geogrid:cost. */
  chargedUsd: z.number().nullable(),
});
const latestOut = historyOut.extend({
  countryIso: z.string(),
  byo: z.boolean(),
  /** True when running this exact selection again now would be free. */
  cached: z.boolean(),
  services: z.array(z.string()),
  cities: z.array(z.string()),
  cells: z.array(cellOut),
});
const serviceAreaOut = z.object({ placeName: z.string(), match: z.string().nullable(), candidates: z.array(z.string()) });

const shapeSelection = (r: PlannerResult) => ({ services: r.services, cities: r.cities, keywords: r.keywords, cells: r.cells as PlannerCell[] });

export const seoPlannerGet = defineAction({
  name: "seo.planner.get",
  description:
    "Plan the keywords for a location: services (what the business does) in cities (where it works). Each number in the result is how many times a month people in the whole country search Google for the exact phrase \"{service} {city}\" (for example \"water heater repair round rock\"), from Google Ads data by DataForSEO. It is NOT the number of searches made by people in that city. Reads: the services, categories and service-area cities of the location's Business Profile (cities matched to the city list of seo.cities.search; unmatched ones listed with candidates); the selection the quote is for (the services and cities you pass, else the latest result's, else the profile's: at most 20 services and 10 cities); latest, the newest finished result (even while a newer one runs) with one cell per service and city (volume null means Google has no data, sent false means Google does not accept the phrase); pending and failed for the newest run of the current data source; the last 10 runs; and quote, the price of one run: chargedUsd in whole cents, the same for 1 or 200 phrases because one Google Ads task is sent, 0 when the same selection under 7 days old is reused or the organization's own DataForSEO key pays. quote and every chargedUsd are null without geogrid:cost (owner, admin, manager). Reads stored data; the only outside call is a free refresh of the country's city list when the stored one is older than 30 days, and when that fails the stored list is used (no list means service areas are not matched). Needs geogrid:read.",
  input: z.object({
    locationId: z.uuid(),
    countryIso: z.enum(COUNTRIES),
    services: z.array(z.string().trim().max(300)).max(100).optional(),
    cities: z.array(z.string().trim().max(300)).max(100).optional(),
  }),
  output: z.object({
    location: z.object({ id: z.string(), workspaceId: z.string(), title: z.string() }),
    seeds: z.object({ services: z.array(z.string()), categories: z.array(z.string()), serviceAreas: z.array(serviceAreaOut) }),
    selection: selectionOut.nullable(),
    latest: latestOut.nullable(),
    pending: z.object({ runId: z.string(), status: z.enum(["queued", "running"]), startedAt: z.string().nullable() }).nullable(),
    failed: z.object({ runId: z.string(), createdAt: z.string(), error: z.string().nullable() }).nullable(),
    history: z.array(historyOut),
    quote: priceOut.nullable(),
  }),
  permission: "geogrid:read",
  kind: "read",
  outsideTransaction: true,
  async handler({ db, actor }, input) {
    const loc = await loadLocation(db, actor, input.locationId, "geogrid:read");
    const iso = assertCountry(input.countryIso);
    const showMoney = roleHasPermission(actor.role, "geogrid:cost");
    // Outside the action transaction: matching the service areas may fill the city list from DataForSEO (a free call).
    const [snap] = await db
      .select({ data: profileSnapshots.data })
      .from(profileSnapshots)
      .where(and(eq(profileSnapshots.locationId, loc.id), eq(profileSnapshots.orgId, actor.orgId)))
      .orderBy(desc(profileSnapshots.takenAt), desc(profileSnapshots.id))
      .limit(1);
    const seeds = plannerSeeds(snap?.data);
    const areas = await matchServiceAreas(db, { countryIso: iso, names: seeds.serviceAreas, orgId: actor.orgId });

    return db.transaction(async (tx) => {
      const { byo, source } = await orgDfsMode(tx, actor.orgId);
      const charged = (r: { chargedUsd: string | null }) => (showMoney ? Number(r.chargedUsd ?? 0) : null);
      const shapeRun = (r: Pick<RunRow, "id" | "status" | "note" | "error" | "createdAt" | "completedAt" | "chargedUsd">) => ({
        runId: r.id,
        status: r.status,
        note: r.note,
        error: r.error,
        createdAt: r.createdAt.toISOString(),
        completedAt: r.completedAt ? r.completedAt.toISOString() : null,
        chargedUsd: charged(r),
      });
      // History is every data source; the result column (up to 200 cells each) is not read for it.
      const runs = await tx
        .select({
          id: seoRuns.id, status: seoRuns.status, note: seoRuns.note, error: seoRuns.error, createdAt: seoRuns.createdAt, completedAt: seoRuns.completedAt,
          chargedUsd: seoRuns.chargedUsd, startedAt: seoRuns.startedAt, dataSource: seoRuns.dataSource,
        })
        .from(seoRuns)
        .where(and(eq(seoRuns.orgId, actor.orgId), eq(seoRuns.locationId, loc.id), eq(seoRuns.kind, "planner")))
        .orderBy(desc(seoRuns.createdAt))
        .limit(SEO_PLANNER.historyShown);
      const [newest] = await tx
        .select()
        .from(seoRuns)
        .where(and(eq(seoRuns.orgId, actor.orgId), eq(seoRuns.locationId, loc.id), eq(seoRuns.kind, "planner"), eq(seoRuns.dataSource, source), eq(seoRuns.status, "done")))
        .orderBy(desc(seoRuns.createdAt))
        .limit(1);
      const top = runs.find((r) => r.dataSource === source);
      const pending = top && (top.status === "queued" || top.status === "running") ? { runId: top.id, status: top.status, startedAt: top.startedAt ? top.startedAt.toISOString() : null } : null;
      const failed = top?.status === "failed" ? { runId: top.id, createdAt: top.createdAt.toISOString(), error: top.error } : null;
      const now = new Date();

      let latest: z.output<typeof latestOut> | null = null;
      if (newest) {
        const r = newest.result as PlannerResult;
        const hit = await findCached(tx, actor.orgId, loc.id, newest.cacheKey, now, source);
        latest = { ...shapeRun(newest), countryIso: newest.countryIso, byo: newest.byo, cached: !!hit, services: r.services, cities: r.cities, cells: r.cells };
      }

      // The selection the quote is for: what was passed, else the latest result's, else the profile's.
      let selection: PlannerResult | null;
      if (input.services && input.cities) selection = plannerSelection({ services: input.services, cities: input.cities });
      else if (newest && newest.countryIso === iso) selection = newest.result as PlannerResult;
      else {
        const services: string[] = [];
        for (const s of [...seeds.services, ...seeds.categories]) if (!services.some((x) => normalizeSeed(x) === normalizeSeed(s))) services.push(s);
        const cities = areas.flatMap((a) => (a.match ? [a.match] : [])).filter((c, i, all) => all.findIndex((x) => adsKey(cityPlainName(x)) === adsKey(cityPlainName(c))) === i);
        try {
          selection = plannerSelection({ services: services.slice(0, SEO_PLANNER.maxServices), cities: cities.slice(0, SEO_PLANNER.maxCities) });
        } catch {
          selection = null;
        }
      }

      let quote: z.output<typeof priceOut> | null = null;
      if (showMoney && selection) {
        const sel = selection;
        const key = keyOf(loc, iso, sel.keywords);
        const cached = await findCached(tx, actor.orgId, loc.id, key, now, source);
        const price = await priceOf(tx, actor.orgId, plannerEstimateUsd(), byo);
        quote = await priceInfo(tx, actor, { ...price, cached, source, byo, sourceUrls: [SEO_PRICES.googleAdsLive.sourceUrl], verifiedOn: SEO_PRICES.googleAdsLive.verifiedOn, now });
      }
      return {
        location: { id: loc.id, workspaceId: loc.workspaceId, title: loc.title ?? loc.name },
        seeds: { services: seeds.services, categories: seeds.categories, serviceAreas: areas },
        selection: selection ? shapeSelection(selection) : null,
        latest,
        pending,
        failed,
        history: runs.map(shapeRun),
        quote,
      };
    });
  },
});

/** Every city must be a geotarget we offer for the country: the stored list (the city search fills it), or the sample list in fixture mode. */
async function assertCities(tx: Tx, iso: string, names: string[], source: RankSource): Promise<void> {
  const stored = await tx.select({ n: dfsGeoLocations.locationName }).from(dfsGeoLocations).where(and(eq(dfsGeoLocations.countryIso, iso), inArray(dfsGeoLocations.locationName, names)));
  const known = new Set(stored.map((r) => r.n));
  if (source === "fixture") {
    for (const g of fixtureGeoRows(iso)) if ((SEO_KEYWORDS.cityTypes as readonly string[]).includes(g.location_type)) known.add(g.location_name);
  }
  if (!names.every((n) => known.has(n))) throw new CoreError("INVALID_INPUT", "Pick every city from the list");
}

export const seoPlannerRun = defineAction({
  name: "seo.planner.run",
  description:
    "Get monthly Google search volumes for every service and city of a location: one number per \"{service} {city}\" phrase (for example \"water heater repair round rock\"), as the monthly searches in the whole country for that exact phrase, NOT the searches made by people in that city. Give 1 to 20 services (2 to 80 characters; the location's own come from seo.planner.get seeds) and 1 to 10 cities (names from seo.cities.search or seo.planner.get seeds.serviceAreas). One run sends ONE Google Ads task to DataForSEO whatever the number of phrases, so the price is the same for 1 or 200; it costs DataForSEO credit, charged to the organization's credit with its markup: maxChargeUsd is required and the call is refused when the current price is higher, so pass quote.chargedUsd from seo.planner.get for the same selection. With the organization's own DataForSEO key OpenGMB charges nothing (maxChargeUsd 0 is enough). The same selection for the same location within 7 days returns the stored result at no cost, even when Google had no data; a failed run costs nothing. Phrases Google does not accept are not sent. Results arrive asynchronously and are read with seo.planner.get. Needs geogrid:manage (owner, admin, manager).",
  input: z.object({
    locationId: z.uuid(),
    countryIso: z.enum(COUNTRIES),
    services: z.array(z.string().trim().max(300)).min(1).max(SEO_PLANNER.maxServices),
    cities: z.array(z.string().trim().max(300)).min(1).max(SEO_PLANNER.maxCities),
    maxChargeUsd: z.number().min(0),
  }),
  output: z.object({ runId: z.string(), status: runStatus, cached: z.boolean(), chargedUsd: z.number() }),
  permission: "geogrid:manage",
  kind: "write",
  async preview(ctx, input) {
    const got = (await ctx.read("seo.planner.get", { locationId: input.locationId, countryIso: input.countryIso, services: input.services, cities: input.cities })) as {
      location: { title: string };
      selection: { services: string[]; cities: string[]; keywords: string[] } | null;
      quote: z.output<typeof priceOut> | null;
    };
    const s = got.selection;
    const e = got.quote;
    return {
      summary: `Service planner for ${got.location.title}: ${s?.services.length ?? 0} services x ${s?.cities.length ?? 0} cities (${s?.keywords.length ?? 0} phrases): ${e ? priceLine(e, input.maxChargeUsd) : "price not shown to your role"}`,
      diff: e,
    };
  },
  async handler({ tx, db, actor, audit }, input) {
    const loc = await loadLocation(tx, actor, input.locationId, "geogrid:manage");
    const iso = assertCountry(input.countryIso);
    const sel = plannerSelection({ services: input.services, cities: input.cities });
    const { byo, source } = await orgDfsMode(tx, actor.orgId);
    await assertCities(tx, iso, sel.cities, source);
    const now = new Date();
    const key = keyOf(loc, iso, sel.keywords);
    let cached = await findCached(tx, actor.orgId, loc.id, key, now, source);
    if (!cached) {
      // Two identical requests at once: the second waits here, then finds the first one's run and reuses it.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('seo.planner:' || ${key}))`);
      cached = await findCached(tx, actor.orgId, loc.id, key, now, source);
    }
    if (cached) {
      let resultUpdated = false;
      if (cached.status === "done") {
        // The numbers are the same, but the request may name services or cities whose cells were never sent: show them as "Not checked".
        const [row] = await tx.select({ result: seoRuns.result }).from(seoRuns).where(eq(seoRuns.id, cached.id));
        const stored = row?.result as PlannerResult | undefined;
        const have = new Set((stored?.cells ?? []).map((c) => `${c.service}\u0000${c.city}`));
        if (stored?.cells && sel.cells.some((c) => !have.has(`${c.service}\u0000${c.city}`))) {
          await tx.update(seoRuns).set({ result: reflectRequest(stored, sel) }).where(eq(seoRuns.id, cached.id));
          resultUpdated = true;
        }
      }
      await audit({ action: "seo.planner.reopened", entityType: "workspace", entityId: loc.workspaceId, before: null, after: { runId: cached.id, locationId: loc.id, resultUpdated } });
      return { runId: cached.id, status: cached.status, cached: true, chargedUsd: 0 };
    }

    const { providerUsd, chargedUsd } = await priceOf(tx, actor.orgId, plannerEstimateUsd(), byo);
    if (chargedUsd > input.maxChargeUsd + 1e-9) {
      throw new CoreError("INVALID_INPUT", `The price is now $${chargedUsd.toFixed(2)}. Check the estimate and try again.`);
    }
    // An own-key run (byo is stored on the run) takes no budget, credit or platform cap and leaves no spend row.
    const spendId = await reserveSpend(tx, db, actor, { source, byo, chargedUsd, providerUsd, kind: "seo_planner", now });
    const [run] = await tx
      .insert(seoRuns)
      .values({
        orgId: actor.orgId,
        workspaceId: loc.workspaceId,
        locationId: loc.id,
        kind: "planner",
        countryIso: iso,
        languageCode: SEO_PLANNER.languageCode,
        cacheKey: key,
        dataSource: source,
        byo,
        status: "queued",
        estimateChargeUsd: chargedUsd.toFixed(4),
        providerEstimateUsd: providerUsd.toFixed(6),
        spendId,
        result: sel,
        createdBy: actor.userId,
      })
      .returning({ id: seoRuns.id });
    await enqueueJob(tx, SEO_RUNS_QUEUE, { runId: run!.id });
    await audit({ action: "seo.planner.ran", entityType: "workspace", entityId: loc.workspaceId, before: null, after: { locationId: loc.id, phrases: sel.keywords.length, estimateChargeUsd: chargedUsd } });
    return { runId: run!.id, status: "queued" as const, cached: false, chargedUsd: source === "live" && !byo ? chargedUsd : 0 };
  },
});
