import { shownPageUrl } from "../geogrid/drivers/google-redirect";
import { and, desc, eq, getTableColumns, gte, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { locations, seoRuns, type Db, type Tx } from "@opengmb/db";
import { AccessError, authorize, type Actor } from "../actor";
import { DFS_COUNTRY_LOCATIONS } from "../config/dfs-locations";
import { SEO_PRICES, SEO_RUNS, SEO_SERP } from "../config/seo";
import { CoreError } from "../errors";
import { normalizeDomain } from "../geogrid/drivers";
import { orgDfsMode, type RankSource } from "../geogrid/drivers/source";
import { enqueueJob } from "../jobs";
import { roleHasPermission } from "../permissions";
import { defineAction } from "../registry";
import { serpCacheKey, serpEstimateUsd } from "../seo/runs/estimate";
import { SEO_RUNS_QUEUE, type SerpResult } from "../seo/runs/run";
import { loadWorkspace, priceInfo, priceLine, priceOf, priceOut, reserveSpend } from "../seo/runs/shared";

const COUNTRIES = Object.keys(DFS_COUNTRY_LOCATIONS.codes) as [string, ...string[]];

const place = z.object({
  workspaceId: z.uuid(),
  keyword: z.string().trim().min(2).max(80),
  countryIso: z.enum(COUNTRIES),
  /** One of the workspace's locations: Google is asked from its map centre (it must have one), and its name and website are looked for in the results. Without it the whole country is searched. */
  locationId: z.uuid().optional(),
  /** The client's website, for example "example.com". */
  targetDomain: z.string().trim().min(3).max(200).optional(),
});
type Place = z.output<typeof place>;
const quoteIn = place.omit({ workspaceId: true });

const keyOf = (workspaceId: string, p: { keyword: string; countryIso: string; locationId?: string; targetDomain?: string }) =>
  serpCacheKey({ workspaceId, keyword: p.keyword, countryIso: p.countryIso, locationId: p.locationId ?? null, targetDomain: normalizeDomain(p.targetDomain) });

/**
 * A stored result that makes a repeat free: a `done` run with a result, newer than the cache window; or an in-flight run (queued
 * or running, not yet stale) with the same query, so a double click buys one search.
 */
async function findCached(tx: Tx | Db, orgId: string, key: string, now: Date, source: RankSource) {
  const since = new Date(now.getTime() - SEO_SERP.cacheHours * 3_600_000);
  const inFlightSince = new Date(now.getTime() - SEO_RUNS.sweepQueuedAfterMs);
  const candidates = await tx
    .select({ id: seoRuns.id, status: seoRuns.status, createdAt: seoRuns.createdAt, note: seoRuns.note })
    .from(seoRuns)
    .where(and(eq(seoRuns.orgId, orgId), eq(seoRuns.kind, "serp"), eq(seoRuns.cacheKey, key), inArray(seoRuns.status, ["done", "queued", "running"]), eq(seoRuns.dataSource, source), gte(seoRuns.createdAt, since)))
    .orderBy(desc(seoRuns.createdAt))
    .limit(10);
  return candidates.find((c) => (c.status === "done" ? c.note === null : c.createdAt >= inFlightSince)) ?? null;
}

async function loadLocation(tx: Tx | Db, orgId: string, workspaceId: string, locationId: string) {
  const [loc] = await tx
    .select({ id: locations.id, title: locations.title, name: locations.name, centerLat: locations.centerLat, centerLng: locations.centerLng })
    .from(locations)
    .where(and(eq(locations.id, locationId), eq(locations.orgId, orgId), eq(locations.workspaceId, workspaceId)));
  if (!loc) throw new CoreError("NOT_FOUND", "Location not found");
  // A paid check is never labelled with a place it did not search: no centre, no check (and no price).
  if (loc.centerLat === null || loc.centerLng === null) {
    throw new CoreError("INVALID_INPUT", "This location has no map centre yet. Set its map position in the location's profile first.");
  }
  return loc;
}

const searchedOut = z.object({ kind: z.enum(["location", "country"]), locationName: z.string().nullable(), countryIso: z.string().nullable() });
type Searched = z.output<typeof searchedOut>;
const placeOf = (loc: { title: string | null; name: string } | null, countryIso: string): Searched =>
  loc ? { kind: "location", locationName: loc.title ?? loc.name, countryIso: null } : { kind: "country", locationName: null, countryIso };

async function quote(tx: Tx, actor: Actor, workspaceId: string, p: z.output<typeof quoteIn>) {
  const now = new Date();
  const loc = p.locationId ? await loadLocation(tx, actor.orgId, workspaceId, p.locationId) : null;
  const { byo, source } = await orgDfsMode(tx, actor.orgId);
  const cached = await findCached(tx, actor.orgId, keyOf(workspaceId, p), now, source);
  const price = await priceOf(tx, actor.orgId, serpEstimateUsd(), byo);
  return { price: await priceInfo(tx, actor, { ...price, cached, source, byo, sourceUrls: [SEO_PRICES.serpLive.sourceUrl], verifiedOn: SEO_PRICES.serpLive.verifiedOn, now }), place: placeOf(loc, p.countryIso) };
}

const itemOut = z.object({
  kind: z.enum(["local_pack", "organic"]).optional(),
  rank: z.number(),
  rankAbsolute: z.number().nullable(),
  title: z.string().nullable(),
  domain: z.string().nullable().optional(),
  url: z.string().nullable().optional(),
  rating: z.number().nullable(),
  reviewCount: z.number().nullable().optional(),
});
const runOut = z.object({
  id: z.string(),
  workspaceId: z.string(),
  locationId: z.string().nullable(),
  keyword: z.string(),
  countryIso: z.string(),
  /** Where Google was asked from: around a location's map centre, or the whole country. Fixed when the check was requested; for a finished run it is what was searched. */
  searched: searchedOut.nullable(),
  targetName: z.string().nullable(),
  targetDomain: z.string().nullable(),
  dataSource: z.enum(["fixture", "sandbox", "live"]),
  byo: z.boolean(),
  status: z.enum(["queued", "running", "done", "failed"]),
  /** Null unless the role has geogrid:cost. */
  chargedUsd: z.number().nullable(),
  error: z.string().nullable(),
  createdAt: z.string(),
  completedAt: z.string().nullable(),
  /** The map pack (up to 3) and the top 10 results, and where the client's own listing and site are; null until the run is done. */
  result: z
    .object({
      items: z.array(itemOut),
      own: z.object({ localPackRank: z.number().nullable(), organicRank: z.number().nullable(), organicUrl: z.string().nullable() }).nullable(),
    })
    .nullable(),
});

export const seoSerpGet = defineAction({
  name: "seo.serp.get",
  description:
    "Read Google results checks. Give exactly one of runId (one check: the map pack of up to 3 businesses and the top 10 organic results with rank, title and domain, and where the client's own business listing and website are when a location was chosen; status queued or running means it is still working) or workspaceId (the last 20 checks of that workspace, without results). With workspaceId you can also pass quote {keyword, countryIso, locationId?, targetDomain?} to get the price and the place that would be searched (quotePlace) before a check; a location without a map centre is refused (chargedUsd, whole cents; 0 when a stored result under 24 hours old is reused or the organization's own DataForSEO key pays). Prices and chargedUsd need geogrid:cost (owner, admin, manager); client roles get null. Reads stored data only. Needs geogrid:read.",
  input: z.object({ runId: z.uuid().optional(), workspaceId: z.uuid().optional(), quote: quoteIn.optional() }),
  output: z.object({ run: runOut.nullable(), history: z.array(runOut), quote: priceOut.nullable(), quotePlace: searchedOut.nullable() }),
  permission: "geogrid:read",
  kind: "read",
  async handler({ tx, actor }, input) {
    if (!!input.runId === !!input.workspaceId) throw new CoreError("INVALID_INPUT", "Give exactly one of runId or workspaceId");
    if (input.quote && !input.workspaceId) throw new CoreError("INVALID_INPUT", "quote needs workspaceId");
    const showMoney = roleHasPermission(actor.role, "geogrid:cost");
    const shape = (r: Omit<typeof seoRuns.$inferSelect, "result">, result: SerpResult | null, searched: Searched | null) => ({
      id: r.id,
      workspaceId: r.workspaceId,
      locationId: r.locationId,
      keyword: r.keyword ?? "",
      countryIso: r.countryIso,
      searched,
      targetName: r.targetName,
      targetDomain: r.targetDomain,
      dataSource: r.dataSource,
      byo: r.byo,
      status: r.status,
      chargedUsd: showMoney ? Number(r.chargedUsd ?? 0) : null,
      error: r.error,
      createdAt: r.createdAt.toISOString(),
      completedAt: r.completedAt ? r.completedAt.toISOString() : null,
      // A result stored before FX3 may carry a redirect link as a page: it is hidden, never returned as the ranking page.
      result: result && result.items ? ({ ...result, items: result.items.map((i) => ({ ...i, url: shownPageUrl(i.url) })), own: result.own ? { ...result.own, organicUrl: shownPageUrl(result.own.organicUrl) } : result.own } as z.input<typeof runOut>["result"]) : null,
    });
    if (input.runId) {
      const [r] = await tx.select().from(seoRuns).where(and(eq(seoRuns.id, input.runId), eq(seoRuns.orgId, actor.orgId), eq(seoRuns.kind, "serp")));
      if (!r) throw new AccessError("NOT_FOUND", "Check not found", { reason: "not_found_in_workspace", resource: "check" });
      authorize(actor, "geogrid:read", { workspaceId: r.workspaceId });
      return { run: shape(r, r.status === "done" ? (r.result as SerpResult) : null, (r.result as { searched?: Searched }).searched ?? null), history: [], quote: null, quotePlace: null };
    }
    await loadWorkspace(tx, actor, input.workspaceId!, "geogrid:read");
    const { result: _omit, ...cols } = getTableColumns(seoRuns);
    void _omit;
    const list = await tx
      .select({ ...cols, searched: sql<Searched | null>`${seoRuns.result}->'searched'` })
      .from(seoRuns)
      .where(and(eq(seoRuns.orgId, actor.orgId), eq(seoRuns.workspaceId, input.workspaceId!), eq(seoRuns.kind, "serp")))
      .orderBy(desc(seoRuns.createdAt))
      .limit(SEO_SERP.historyShown);
    const q = input.quote && showMoney ? await quote(tx, actor, input.workspaceId!, input.quote) : null;
    return { run: null, history: list.map(({ searched, ...r }) => shape(r, null, searched)), quote: q?.price ?? null, quotePlace: q?.place ?? null };
  },
});

export const seoSerpCheck = defineAction({
  name: "seo.serp.check",
  description:
    "Check what Google shows for one keyword: the map pack and the top 10 organic results, and where the client's own business listing and website are when a locationId is given (the business name comes from that location, the website from targetDomain). Without a locationId the whole country is searched; with one, Google is asked from that location's map centre (a location without a centre is refused) and the result says which. Costs DataForSEO credit, charged to the organization's credit with its markup: maxChargeUsd is required and the call is refused when the current price is higher, so pass the price you were shown (seo.serp.get with quote). With the organization's own DataForSEO key OpenGMB charges nothing (maxChargeUsd 0 is enough). A check repeated within 24 hours returns the stored one at no cost. Results arrive asynchronously and are read with seo.serp.get. Needs geogrid:manage (owner, admin, manager).",
  input: place.extend({ maxChargeUsd: z.number().min(0) }),
  output: z.object({ runId: z.string(), status: z.enum(["queued", "running", "done", "failed"]), cached: z.boolean(), chargedUsd: z.number() }),
  permission: "geogrid:manage",
  kind: "write",
  async preview(ctx, input) {
    const { maxChargeUsd, ...q } = input;
    const { workspaceId, ...rest } = q;
    const got = (await ctx.read("seo.serp.get", { workspaceId, quote: rest })) as { quote: z.output<typeof priceOut> | null; quotePlace: Searched | null };
    const e = got.quote;
    const where = got.quotePlace?.kind === "location" ? `around ${got.quotePlace.locationName}` : `${input.countryIso}, the whole country`;
    return { summary: `Google results for "${input.keyword}" in ${where}: ${e ? priceLine(e, maxChargeUsd) : "price not shown to your role"}`, diff: e };
  },
  async handler({ tx, db, actor, audit }, input: Place & { maxChargeUsd: number }) {
    await loadWorkspace(tx, actor, input.workspaceId, "geogrid:manage");
    const loc = input.locationId ? await loadLocation(tx, actor.orgId, input.workspaceId, input.locationId) : null;
    const { byo, source } = await orgDfsMode(tx, actor.orgId);
    const now = new Date();
    const key = keyOf(input.workspaceId, input);
    let cached = await findCached(tx, actor.orgId, key, now, source);
    if (!cached) {
      // Two identical requests at once: the second waits here, then finds the first one's run and reuses it.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('seo.serp:' || ${key}))`);
      cached = await findCached(tx, actor.orgId, key, now, source);
    }
    if (cached) {
      await audit({ action: "seo.serp.reopened", entityType: "workspace", entityId: input.workspaceId, before: null, after: { runId: cached.id, keyword: input.keyword } });
      return { runId: cached.id, status: cached.status, cached: true, chargedUsd: 0 };
    }

    const { providerUsd, chargedUsd } = await priceOf(tx, actor.orgId, serpEstimateUsd(), byo);
    if (chargedUsd > input.maxChargeUsd + 1e-9) {
      throw new CoreError("INVALID_INPUT", `The price is now $${chargedUsd.toFixed(2)}. Check the estimate and try again.`);
    }
    // An own-key run (byo is stored on the run) takes no budget, credit or platform cap and leaves no spend row.
    const spendId = await reserveSpend(tx, db, actor, { source, byo, chargedUsd, providerUsd, kind: "seo_serp", now });
    const [run] = await tx
      .insert(seoRuns)
      .values({
        orgId: actor.orgId,
        workspaceId: input.workspaceId,
        locationId: loc?.id ?? null,
        kind: "serp",
        keyword: input.keyword.trim().toLowerCase().replace(/\s+/g, " "),
        countryIso: input.countryIso,
        languageCode: "en",
        targetName: loc ? (loc.title ?? loc.name) : null,
        targetDomain: normalizeDomain(input.targetDomain),
        cacheKey: key,
        dataSource: source,
        byo,
        status: "queued",
        estimateChargeUsd: chargedUsd.toFixed(4),
        providerEstimateUsd: providerUsd.toFixed(6),
        spendId,
        // What this check will search, fixed now: the worker never falls back to the country for a run requested for a location.
        result: { searched: placeOf(loc, input.countryIso) },
        createdBy: actor.userId,
      })
      .returning({ id: seoRuns.id });
    await enqueueJob(tx, SEO_RUNS_QUEUE, { runId: run!.id });
    await audit({
      action: "seo.serp.requested",
      entityType: "workspace",
      entityId: input.workspaceId,
      before: null,
      after: { keyword: input.keyword, countryIso: input.countryIso, locationId: loc?.id ?? null, estimateChargeUsd: chargedUsd },
    });
    return { runId: run!.id, status: "queued" as const, cached: false, chargedUsd: source === "live" && !byo ? chargedUsd : 0 };
  },
});
