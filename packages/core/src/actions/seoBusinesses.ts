import { and, desc, eq, gte, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { platformDfsSpend, seoRuns, type Db, type Tx } from "@opengmb/db";
import { AccessError, authorize } from "../actor";
import { usdToMicro } from "../ai/money";
import { debit } from "../billing";
import { SEO_BUSINESSES, SEO_PRICES, SEO_RUNS } from "../config/seo";
import { CoreError } from "../errors";
import { getGridBilling } from "../geogrid/cost";
import { DfsAccountError } from "../geogrid/drivers/errors";
import { orgDfsMode, type RankSource } from "../geogrid/drivers/source";
import { sendAlert } from "../monitoring/alert";
import { roleHasPermission } from "../permissions";
import { defineAction } from "../registry";
import { businessCacheKey, businessSearchEstimateUsd, mapListings, normalizeBusinessKeyword, type Business } from "../seo/businesses/map";
import { businessTransport } from "../seo/businesses/transport";
import { chargeShownUsd } from "../seo/money";
import { loadWorkspace, priceInfo, priceLine, priceOf, priceOut, reserveSpend } from "../seo/runs/shared";

const search = z.object({
  workspaceId: z.uuid(),
  /** What to look for, for example "dentist". */
  keyword: z.string().trim().min(2).max(80),
  /** The point to search around (a map position), for example copied from Google Maps. */
  centerLat: z.number().min(-90).max(90),
  centerLng: z.number().min(-180).max(180),
});
type Search = z.output<typeof search>;
const quoteIn = search.omit({ workspaceId: true });

const businessOut = z.object({
  name: z.string(),
  placeId: z.string(),
  address: z.string().nullable(),
  category: z.string().nullable(),
  rating: z.number().nullable(),
  reviewCount: z.number().nullable(),
  lat: z.number(),
  lng: z.number(),
});
const runOut = z.object({
  id: z.string(),
  workspaceId: z.string(),
  keyword: z.string(),
  centerLat: z.number().nullable(),
  centerLng: z.number().nullable(),
  dataSource: z.enum(["fixture", "sandbox", "live"]),
  /** Null unless the role has geogrid:cost. */
  chargedUsd: z.number().nullable(),
  createdAt: z.string(),
  /** Empty for a stored search that found nothing. */
  businesses: z.array(businessOut),
});

type Stored = { businesses: Business[]; center: { lat: number; lng: number } };

/**
 * A done search inside its window: 24 hours for one with results, SEO_BUSINESSES.emptyCacheHours for one that found nothing (a repeat of
 * an empty search is free for the customer either way; the short window only keeps it from burning our platform cap again and again).
 */
async function findCached(tx: Tx | Db, orgId: string, key: string, now: Date, source: RankSource) {
  const since = new Date(now.getTime() - SEO_BUSINESSES.cacheHours * 3_600_000);
  const emptySince = new Date(now.getTime() - SEO_BUSINESSES.emptyCacheHours * 3_600_000);
  const [row] = await tx
    .select({ id: seoRuns.id, status: seoRuns.status, createdAt: seoRuns.createdAt, result: seoRuns.result })
    .from(seoRuns)
    .where(
      and(
        eq(seoRuns.orgId, orgId),
        eq(seoRuns.kind, "business_search"),
        eq(seoRuns.cacheKey, key),
        eq(seoRuns.status, "done"),
        eq(seoRuns.dataSource, source),
        or(and(sql`${seoRuns.note} is null`, gte(seoRuns.createdAt, since)), and(eq(seoRuns.note, "empty"), gte(seoRuns.createdAt, emptySince))),
      ),
    )
    .orderBy(desc(seoRuns.createdAt))
    .limit(1);
  return row ?? null;
}

/** The same search already asked and not yet settled (younger than the sweep's stale age): a second click must not reserve again. */
async function findInFlight(tx: Tx | Db, orgId: string, key: string, now: Date) {
  const since = new Date(now.getTime() - SEO_RUNS.sweepRunningAfterMs);
  const [row] = await tx
    .select({ id: seoRuns.id })
    .from(seoRuns)
    .where(and(eq(seoRuns.orgId, orgId), eq(seoRuns.kind, "business_search"), eq(seoRuns.cacheKey, key), eq(seoRuns.status, "running"), gte(seoRuns.createdAt, since)))
    .limit(1);
  return row ?? null;
}

const keyOf = (workspaceId: string, p: { keyword: string; centerLat: number; centerLng: number }) =>
  businessCacheKey({ workspaceId, keyword: p.keyword, lat: p.centerLat, lng: p.centerLng });

export const seoBusinessesGet = defineAction({
  name: "seo.businesses.get",
  description:
    "Read business finder searches (Google Maps results around a point, with each business's name, address, rating and Google place id). Give exactly one of runId (one stored search with its businesses) or workspaceId (the last 10 searches of that workspace). With workspaceId you can also pass quote {keyword, centerLat, centerLng} to get the price before a search (chargedUsd, whole cents; 0 when a stored result under 24 hours old is reused or the organization's own DataForSEO key pays). Prices need geogrid:cost (owner, admin, manager); client roles get null. Reads stored data only. Needs geogrid:read.",
  input: z.object({ runId: z.uuid().optional(), workspaceId: z.uuid().optional(), quote: quoteIn.optional() }),
  output: z.object({ run: runOut.nullable(), history: z.array(runOut), quote: priceOut.nullable() }),
  permission: "geogrid:read",
  kind: "read",
  async handler({ tx, actor }, input) {
    if (!!input.runId === !!input.workspaceId) throw new CoreError("INVALID_INPUT", "Give exactly one of runId or workspaceId");
    if (input.quote && !input.workspaceId) throw new CoreError("INVALID_INPUT", "quote needs workspaceId");
    const showMoney = roleHasPermission(actor.role, "geogrid:cost");
    const shape = (r: typeof seoRuns.$inferSelect) => {
      const stored = r.result as Partial<Stored>;
      return {
        id: r.id,
        workspaceId: r.workspaceId,
        keyword: r.keyword ?? "",
        centerLat: stored.center?.lat ?? null,
        centerLng: stored.center?.lng ?? null,
        dataSource: r.dataSource,
        chargedUsd: showMoney ? Number(r.chargedUsd ?? 0) : null,
        createdAt: r.createdAt.toISOString(),
        businesses: stored.businesses ?? [],
      };
    };
    if (input.runId) {
      const [r] = await tx.select().from(seoRuns).where(and(eq(seoRuns.id, input.runId), eq(seoRuns.orgId, actor.orgId), eq(seoRuns.kind, "business_search")));
      if (!r) throw new AccessError("NOT_FOUND", "Search not found", { reason: "not_found_in_workspace", resource: "search" });
      authorize(actor, "geogrid:read", { workspaceId: r.workspaceId });
      return { run: shape(r), history: [], quote: null };
    }
    await loadWorkspace(tx, actor, input.workspaceId!, "geogrid:read");
    const list = await tx
      .select()
      .from(seoRuns)
      .where(and(eq(seoRuns.orgId, actor.orgId), eq(seoRuns.workspaceId, input.workspaceId!), eq(seoRuns.kind, "business_search"), inArray(seoRuns.status, ["done"])))
      .orderBy(desc(seoRuns.createdAt))
      .limit(SEO_BUSINESSES.historyShown);
    let quote = null;
    if (input.quote && showMoney) {
      const now = new Date();
      const { byo, source } = await orgDfsMode(tx, actor.orgId);
      const cached = await findCached(tx, actor.orgId, keyOf(input.workspaceId!, input.quote), now, source);
      const price = await priceOf(tx, actor.orgId, businessSearchEstimateUsd(), byo);
      quote = await priceInfo(tx, actor, { ...price, cached, source, byo, sourceUrls: [SEO_PRICES.mapsLive.sourceUrl], verifiedOn: SEO_PRICES.mapsLive.verifiedOn, now });
    }
    return { run: null, history: list.map(shape), quote };
  },
});

export const seoBusinessesSearch = defineAction({
  name: "seo.businesses.search",
  description:
    "Find businesses near a point: Google Maps results for a keyword such as \"dentist\" around centerLat/centerLng (about 8 km), up to 20 listings with name, address, category, rating, review count, Google place id and position. Use a result's placeId, name and position (lat, lng) to start a Quick scan with geogrid.quickScans.create. Costs DataForSEO credit, charged to the organization's credit with its markup: maxChargeUsd is required and the call is refused when the current price is higher, so pass the price you were shown (seo.businesses.get with quote). A provider error or a search that finds nothing is not charged. With the organization's own DataForSEO key OpenGMB charges nothing (maxChargeUsd 0 is enough). A search repeated within 24 hours returns the stored one at no cost. Needs geogrid:manage (owner, admin, manager).",
  input: search.extend({ maxChargeUsd: z.number().min(0) }),
  output: z.object({ runId: z.string(), cached: z.boolean(), chargedUsd: z.number(), dataSource: z.enum(["fixture", "sandbox", "live"]), businesses: z.array(businessOut) }),
  permission: "geogrid:manage",
  kind: "write",
  billingAccountFirst: true,
  async preview(ctx, input) {
    const { maxChargeUsd, workspaceId, ...rest } = input;
    const got = (await ctx.read("seo.businesses.get", { workspaceId, quote: rest })) as { quote: z.output<typeof priceOut> | null };
    const e = got.quote;
    return { summary: `Find "${input.keyword}" businesses around ${input.centerLat.toFixed(4)}, ${input.centerLng.toFixed(4)}: ${e ? priceLine(e, maxChargeUsd) : "price not shown to your role"}`, diff: e };
  },
  async handler({ tx, db, actor, audit }, input: Search & { maxChargeUsd: number }) {
    await loadWorkspace(tx, actor, input.workspaceId, "geogrid:manage");
    const { byo, source } = await orgDfsMode(tx, actor.orgId);
    const now = new Date();
    const key = keyOf(input.workspaceId, input);
    const cached = await findCached(tx, actor.orgId, key, now, source);
    if (cached) {
      await audit({ action: "seo.businesses.reopened", entityType: "workspace", entityId: input.workspaceId, before: null, after: { runId: cached.id, keyword: input.keyword } });
      return { runId: cached.id, cached: true, chargedUsd: 0, dataSource: source, businesses: (cached.result as Stored).businesses };
    }
    const transport = await businessTransport(tx, actor.orgId, { byo, source });
    if (!transport) throw new CoreError("NOT_CONFIGURED", "The organization's own DataForSEO key was removed. Add it again in Rank tracking > Usage and key.");

    // Step 1, its own short committed transaction: the gates (budget, credit, platform cap) and the reservation, so the money locks they
    // take are released before the provider is called. The 'running' row carries the price shown and counts in the monthly budget.
    const reserved = await db.transaction(async (t) => {
      // Two identical clicks at once: the second waits here, then finds the first one's result or running row.
      await t.execute(sql`select pg_advisory_xact_lock(hashtext('seo.businesses:' || ${key}))`);
      const again = await findCached(t, actor.orgId, key, now, source);
      if (again) return { cached: again };
      if (await findInFlight(t, actor.orgId, key, now)) throw new CoreError("CONFLICT", "This search is already running. Try again in a moment.");
      const { providerUsd, chargedUsd } = await priceOf(t, actor.orgId, businessSearchEstimateUsd(), byo);
      if (chargedUsd > input.maxChargeUsd + 1e-9) {
        throw new CoreError("INVALID_INPUT", `The price is now $${chargedUsd.toFixed(2)}. Check the estimate and try again.`);
      }
      const spendId = await reserveSpend(t, db, actor, { source, byo, chargedUsd, providerUsd, kind: "seo_businesses", now });
      const [run] = await t
        .insert(seoRuns)
        .values({
          orgId: actor.orgId,
          workspaceId: input.workspaceId,
          kind: "business_search",
          keyword: normalizeBusinessKeyword(input.keyword),
          // A search around a point has no country.
          countryIso: "",
          languageCode: SEO_BUSINESSES.languageCode,
          cacheKey: key,
          dataSource: source,
          byo,
          status: "running",
          estimateChargeUsd: chargedUsd.toFixed(4),
          providerEstimateUsd: providerUsd.toFixed(6),
          spendId,
          result: { businesses: [], center: { lat: input.centerLat, lng: input.centerLng } } satisfies Stored,
          createdBy: actor.userId,
          startedAt: now,
        })
        .returning({ id: seoRuns.id });
      return { run: { id: run!.id, spendId, chargedUsd } };
    });
    if ("cached" in reserved && reserved.cached) {
      await audit({ action: "seo.businesses.reopened", entityType: "workspace", entityId: input.workspaceId, before: null, after: { runId: reserved.cached.id, keyword: input.keyword } });
      return { runId: reserved.cached.id, cached: true, chargedUsd: 0, dataSource: source, businesses: (reserved.cached.result as Stored).businesses };
    }
    const { id: runId, spendId, chargedUsd } = reserved.run!;

    // Step 2, no transaction and no lock held: the provider call, bounded by SEO_BUSINESSES.timeoutMs.
    let answer: Awaited<ReturnType<typeof transport.mapsLive>> | null = null;
    let accountError: DfsAccountError | null = null;
    try {
      answer = await transport.mapsLive({ keyword: input.keyword, lat: input.centerLat, lng: input.centerLng, zoom: SEO_BUSINESSES.zoom, languageCode: SEO_BUSINESSES.languageCode, depth: SEO_BUSINESSES.depth, timeoutMs: SEO_BUSINESSES.timeoutMs });
    } catch (e) {
      if (e instanceof DfsAccountError) accountError = e;
    }

    // Step 3, a second short transaction: settle. A search that failed costs the customer nothing and records no provider cost (an error
    // answer is not billed); one that found nothing costs the customer nothing but records what the provider billed.
    const businesses = answer ? mapListings(answer.items) : [];
    const empty = answer !== null && businesses.length === 0;
    const live = source === "live" && !byo;
    let charged = 0;
    const settled = await db.transaction(async (t) => {
      if (live && answer && !empty) {
        charged = Math.min(chargeShownUsd(answer.costUsd, (await getGridBilling(t, actor.orgId)).markupPercent), chargedUsd);
      }
      // Only the claim this call holds: if the sweep failed the run meanwhile, nothing here may change the run, the spend row or the ledger.
      const updated = await t
        .update(seoRuns)
        .set({
          status: answer ? "done" : "failed",
          error: answer ? null : accountError ? "account" : "provider",
          note: empty ? "empty" : null,
          result: { businesses, center: { lat: input.centerLat, lng: input.centerLng } } satisfies Stored,
          providerCostUsd: (answer?.costUsd ?? 0).toFixed(6),
          chargedUsd: charged.toFixed(4),
          completedAt: new Date(),
        })
        .where(and(eq(seoRuns.id, runId), eq(seoRuns.status, "running")))
        .returning({ id: seoRuns.id });
      if (updated.length === 0) return false;
      if (live) {
        if (spendId) await t.update(platformDfsSpend).set({ costUsd: (answer?.costUsd ?? 0).toFixed(4) }).where(eq(platformDfsSpend.id, spendId));
        if (charged > 0) await debit(t, { orgId: actor.orgId, reason: "scan", refId: `seo_businesses:${runId}`, microUsd: usdToMicro(charged), now });
      }
      return true;
    });
    // Our own account refusing is ours to fix; the alert goes out after the transaction, with no lock held.
    if (accountError && !byo) {
      const e = accountError as DfsAccountError;
      await sendAlert(`SEO business finder: DataForSEO refused our account (${e.code})`, `A business search could not be made: ${e.message}. Check the balance, the daily cost limit and the IP whitelist in the DataForSEO dashboard.`).catch((err) => console.error("[seo-businesses] alert failed", err));
    }
    if (!answer || !settled) {
      throw new CoreError("NOT_CONFIGURED", "The business search could not be completed. You were not charged. Try again in a minute.");
    }
    await audit({ action: "seo.businesses.searched", entityType: "workspace", entityId: input.workspaceId, before: null, after: { keyword: input.keyword, results: businesses.length, chargedUsd: charged } });
    return { runId, cached: false, chargedUsd: charged, dataSource: source, businesses };
  },
});
