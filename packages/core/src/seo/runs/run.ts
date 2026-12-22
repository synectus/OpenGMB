import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import { locations, platformDfsSpend, seoDomainSnapshots, seoKeywordLists, seoRuns, seoSavedKeywords, type Db } from "@opengmb/db";
import { usdToMicro } from "../../ai/money";
import { debit } from "../../billing";
import { DFS_COUNTRY_LOCATIONS } from "../../config/dfs-locations";
import { GEOGRID_SERP } from "../../config/geogrid";
import { resolveWrappedResults } from "../../geogrid/drivers/goto-converter";
import { organicCollectLine } from "../../geogrid/drivers/google-redirect";
import { SEO_PRICES, SEO_RUNS, SEO_SERP } from "../../config/seo";
import { getGridBilling, roundUpUsd } from "../../geogrid/cost";
import { loadByoCredentials } from "../../geogrid/byo";
import { DfsAccountError } from "../../geogrid/drivers/errors";
import { resolvePointResult } from "../../geogrid/drivers";
import type { RankedResult } from "../../geogrid/drivers/types";
import { enqueueJob } from "../../jobs";
import { sendAlert } from "../../monitoring/alert";
import { workerAudit } from "../../reviews/reply-state";
import { isAdsKeyword } from "../ported/openseo/ads-keyword";
import { mapLabsItems } from "../ported/openseo/labs-items";
import { adsMinuteFull, adsScope, takeSlotWithWait, type KeywordRunDeps, type SeoKeywordRow } from "../keywords/run";
import { runGapCalls, runSuggestCall, type CompetitorSnapshot } from "../competitors/run-competitors";
import { fillCells, type PlannerResult } from "../planner/cells";
import { runDomainCalls, type DomainSnapshot } from "../sites/run-domain";
import { fixtureKeywordTransport, liveKeywordTransport, type SeoRunTransport } from "../keywords/transport";

export const SEO_RUNS_QUEUE = "seo.paid-run";
export const SEO_RUNS_SWEEP_QUEUE = "seo.paid-run-sweep";
/**
 * SEO6 competitor suggestions and keyword gaps. A queue only the SEO6 worker creates and works: the worker that predates SEO6
 * would run such a run as a keyword list refresh (its final `else`), so a run of these kinds is never put on SEO_RUNS_QUEUE.
 */
export const SEO_COMPETITOR_QUEUE = "seo.competitor-run";

export type SeoRunDeps = Omit<KeywordRunDeps, "transport"> & { transport?: SeoRunTransport };
export type SeoRunOutcome = { outcome: "done" | "failed" | "deferred" | "not_queued" };

/** What a finished SERP run stores: the local pack and the top 10, and where the client's own listing and site are. */
export type SerpResult = {
  items: RankedResult[];
  own: { localPackRank: number | null; organicRank: number | null; organicUrl: string | null } | null;
  /** What was actually searched: around a location's map centre (the coordinate used), or the whole country. */
  searched: { kind: "location" | "country"; locationName: string | null; countryIso: string | null; coordinate?: string };
};

/** The transport of a run whose own key is gone: every call fails by name, so the run fails with no charge and our key is never tried. */
function missingKeyTransport(): SeoRunTransport {
  const fail = async (): Promise<never> => {
    throw Object.assign(new Error("The organization's DataForSEO key was removed after this request"), { name: "byo_key_missing" });
  };
  return { labs: fail, labsOverview: fail, serpLive: fail, mapsLive: fail, adsVolume: fail, adsLocations: fail, labsDomain: fail, labsCompetitors: fail, labsIntersection: fail };
}

async function enqueueLater(db: Db, runId: string, seconds: number, deps: SeoRunDeps): Promise<void> {
  if (deps.enqueue) return deps.enqueue(runId, seconds);
  await db.transaction(async (tx) => {
    await enqueueJob(tx, SEO_RUNS_QUEUE, { runId }, { startAfterSeconds: seconds });
  });
}

export async function runSeoJob(db: Db, runId: string, deps: SeoRunDeps = {}): Promise<SeoRunOutcome> {
  const now = deps.now ?? new Date();
  const [run] = await db.select().from(seoRuns).where(eq(seoRuns.id, runId));
  if (!run) return { outcome: "not_queued" };
  // A run left `running` (worker restart, settle error) is claimed again after the stale age; the debit is idempotent.
  const staleBefore = new Date(now.getTime() - SEO_RUNS.staleRunningMs);
  const reclaimable = run.status === "running" && run.startedAt !== null && run.startedAt < staleBefore;
  if (run.status !== "queued" && !reclaimable) return { outcome: "not_queued" };
  const byo = run.byo;
  // Billed by OpenGMB: only a live run on our key. An own-key run is at cost to the customer and settles at 0.
  const live = run.dataSource === "live" && !byo;
  const scope = adsScope(run, byo);
  const hasCity = run.kind === "list_metrics" && !!run.cityLocationName;
  const usesAds = hasCity || run.kind === "planner";

  // Google Ads Live is limited per minute: wait and stay queued. The slot itself is taken just before the Ads call;
  // this look only avoids paying for Labs when the minute is already full.
  if (usesAds && run.dataSource !== "fixture" && (await adsMinuteFull(db, now, scope))) {
    await enqueueLater(db, runId, 60, deps);
    return { outcome: "deferred" };
  }
  const claimed = await db
    .update(seoRuns)
    .set({ status: "running", startedAt: now })
    .where(and(eq(seoRuns.id, runId), or(eq(seoRuns.status, "queued"), and(eq(seoRuns.status, "running"), lt(seoRuns.startedAt, staleBefore)))))
    .returning({ id: seoRuns.id });
  if (claimed.length === 0) return { outcome: "not_queued" };

  // An own-key run reads the key of the organization on the run row; if it is gone the run fails, never on our key.
  const ownKey = byo ? await loadByoCredentials(db, run.orgId) : null;
  const transport: SeoRunTransport =
    byo && !ownKey
      ? missingKeyTransport()
      : (deps.transport ?? (run.dataSource === "fixture" ? fixtureKeywordTransport() : liveKeywordTransport(ownKey ? { credentials: async () => ownKey } : {})));
  let providerTotal = 0;
  let accountError: DfsAccountError | null = null;
  const note = (e: unknown) => {
    if (e instanceof DfsAccountError) accountError = e;
    return e instanceof Error ? e.name : "error";
  };

  let error: string | null = null;
  let resultNote: string | null = null;
  let result: Record<string, unknown> = {};
  let serpLine: string | null = null;
  let listRows: Map<string, SeoKeywordRow> | null = null;
  const locationCode = DFS_COUNTRY_LOCATIONS.codes[run.countryIso]!;
  let snapshots: (DomainSnapshot | CompetitorSnapshot)[] = [];

  if (run.kind === "domain") {
    // Three Labs calls at once, no transaction open. A failed call is `missing`; the run fails only when all three fail.
    const d = await runDomainCalls(transport, { targetDomain: run.targetDomain!, locationCode, languageCode: run.languageCode });
    providerTotal += d.providerTotal;
    for (const e of d.errors) note(e);
    if (d.missing.length > 0) console.log(`[seo-runs] domain run ${runId} missing=${d.missing.join(",")} errors=${d.errors.map((e) => (e instanceof Error ? e.name : "error")).join(",")}`);
    error = d.error;
    if (!error) {
      snapshots = d.snapshots;
      if (d.noData) resultNote = "no_data";
      else if (d.missing.length > 0) resultNote = "partial";
      result = d.missing.length > 0 ? { missing: d.missing } : {};
    }
  } else if (run.kind === "competitor_suggest" || run.kind === "keyword_gap") {
    // The set was frozen on the run row when the check was requested; the live competitor list is never read here.
    const place = { targetDomain: run.targetDomain!, locationCode, languageCode: run.languageCode };
    const set = run.kind === "keyword_gap" ? [...new Set(((run.result as { competitors?: unknown }).competitors as unknown[] | undefined)?.filter((c): c is string => typeof c === "string") ?? [])] : [];
    if (run.kind === "keyword_gap" && set.length === 0) error = "no_competitors";
    else {
      const c = run.kind === "keyword_gap" ? await runGapCalls(transport, place, set) : await runSuggestCall(transport, place);
      providerTotal += c.providerTotal;
      for (const e of c.errors) note(e);
      if (c.missing.length > 0) console.log(`[seo-runs] ${run.kind} run ${runId} missing=${c.missing.length} errors=${c.errors.map((e) => (e instanceof Error ? e.name : "error")).join(",")}`);
      error = c.error;
      if (!error) {
        snapshots = c.snapshots;
        if (c.noData) resultNote = "no_data";
        else if (c.missing.length > 0) resultNote = "partial";
        result = run.kind === "keyword_gap" ? { competitors: set, ...(c.missing.length > 0 ? { missing: c.missing } : {}) } : {};
      }
    }
  } else if (run.kind === "serp") {
    try {
      // The place was fixed when the check was requested. A run requested for a location is never searched without its centre.
      const planned = (run.result as { searched?: SerpResult["searched"] }).searched;
      let coordinate: string | null = null;
      if (planned?.kind === "location") {
        const [loc] = run.locationId ? await db.select({ lat: locations.centerLat, lng: locations.centerLng }).from(locations).where(and(eq(locations.id, run.locationId), eq(locations.orgId, run.orgId))) : [];
        if (!loc || loc.lat === null || loc.lng === null) throw Object.assign(new Error("The location's map centre is gone"), { name: "location_centre_missing" });
        coordinate = `${loc.lat.toFixed(7)},${loc.lng.toFixed(7)},${GEOGRID_SERP.coordinateRadius}`;
      }
      const searched: SerpResult["searched"] = coordinate ? { ...planned!, coordinate } : { kind: "country", locationName: null, countryIso: run.countryIso };
      const r = await transport.serpLive({
        keyword: run.keyword!,
        locationCode,
        locationCoordinate: coordinate,
        languageCode: run.languageCode,
        device: SEO_SERP.device,
        depth: SEO_SERP.depth,
        target: run.targetName || run.targetDomain ? { name: run.targetName ?? "", domain: run.targetDomain } : undefined,
      });
      providerTotal += r.costUsd;
      // One page: the local pack (at most 3) and the top 10 organic results.
      // FX4: the wrapped links of the items kept are resolved once, here, before the match (no database transaction is open; the sandbox never asks).
      const kept = r.results.filter((x) => (x.kind === "local_pack" ? x.rank <= 3 : x.kind === "organic" ? x.rank <= SEO_SERP.depth : false));
      const items = await resolveWrappedResults(kept, run.dataSource === "sandbox" ? undefined : transport.gotoConvert?.bind(transport), "seo-runs");
      if (items.length === 0) error = "no_results";
      else {
        const hasTarget = !!(run.targetName || run.targetDomain);
        // A target with no name must not match an untitled local pack item: a sentinel name never equals a title.
        const own = hasTarget ? resolvePointResult(items, { name: run.targetName || "\u0000", placeId: null, domain: run.targetDomain }) : null;
        const value: SerpResult = { items, own: own ? { localPackRank: own.rank, organicRank: own.organicRank ?? null, organicUrl: own.organicUrl ?? null } : null, searched };
        result = value;
        serpLine = organicCollectLine(runId, items, value.own?.organicRank != null, "seo-runs");
      }
    } catch (e) {
      error = note(e);
    }
  } else if (run.kind === "planner") {
    // One Google Ads task at the country for every sent keyword: a single answer or a single failure, never a partial matrix.
    const requested = run.result as PlannerResult;
    try {
      if (run.dataSource !== "fixture" && !(await takeSlotWithWait(db, deps, scope))) throw Object.assign(new Error("ads_rate_limit"), { name: "ads_rate_limit" });
      const ads = await transport.adsVolume({ keywords: requested.keywords, locationCode, languageCode: run.languageCode });
      providerTotal += ads.costUsd;
      const cells = fillCells(requested.cells, ads.items);
      if (!cells.some((c) => c.sent && c.volume !== null)) resultNote = "no_data";
      result = { ...requested, cells };
    } catch (e) {
      error = note(e);
    }
  } else {
    const requested = ((run.result as { requested?: string[] }).requested ?? []).slice(0, 700);
    try {
      const labs = await transport.labsOverview({ keywords: requested, locationCode, languageCode: run.languageCode });
      providerTotal += labs.costUsd;
      const rows: SeoKeywordRow[] = mapLabsItems(labs.items);
      if (rows.length === 0) error = "no_rows";
      else {
        let out: SeoKeywordRow[] = rows;
        if (hasCity) {
          const keywords = rows.map((r) => r.keyword).filter(isAdsKeyword).slice(0, SEO_PRICES.googleAdsLive.maxKeywordsPerTask);
          if (keywords.length === 0) resultNote = "no_valid_keywords";
          else {
            try {
              if (run.dataSource !== "fixture" && !(await takeSlotWithWait(db, deps, scope))) throw new Error("ads_rate_limit");
              const ads = await transport.adsVolume({ keywords, locationName: run.cityLocationName!, languageCode: run.languageCode });
              providerTotal += ads.costUsd;
              const byKeyword = new Map(ads.items.map((i) => [i.keyword.trim().toLowerCase(), i]));
              // A keyword Google Ads did not answer has no city number; never fall back to the national one.
              out = rows.map((r) => ({ ...r, localVolume: byKeyword.get(r.keyword)?.search_volume ?? null, localCpc: byKeyword.get(r.keyword)?.cpc ?? null }));
            } catch (e) {
              note(e);
              resultNote = "local_volume_failed";
            }
          }
          if (resultNote) out = rows.map((r) => ({ ...r, localVolume: null, localCpc: null }));
        }
        listRows = new Map(out.map((r) => [r.keyword, r]));
        result = { requested, answered: out.length };
      }
    } catch (e) {
      error = note(e);
    }
  }

  // OUR account refusing is ours to fix; an organization's own account is theirs, and the failed run shows it.
  if (accountError && !byo) {
    const e = accountError as DfsAccountError;
    await (deps.alert ?? sendAlert)(
      `SEO ${{ serp: "Google results", domain: "domain overview", competitor_suggest: "competitor websites", keyword_gap: "keyword gap", planner: "service planner", list_metrics: "keyword list", business_search: "business finder" }[run.kind]}: DataForSEO refused our account (${e.code})`,
      `Run ${runId} could not be completed: ${e.message}. Check the balance, the daily cost limit and the IP whitelist in the DataForSEO dashboard.`,
    ).catch((err) => console.error("[seo-runs] alert failed", err));
  }

  const failed = error !== null;
  let charged = 0;
  const settledByUs = await db.transaction(async (tx) => {
    if (live && !failed) {
      const markup = (await getGridBilling(tx, run.orgId)).markupPercent;
      // The charge never exceeds the price shown (the reserved estimate).
      charged = Math.min(roundUpUsd(providerTotal * (1 + markup / 100)), Number(run.estimateChargeUsd));
    }
    // Settle only the claim this invocation holds: if the sweep failed the run or a second invocation claimed it again
    // (a new started_at), nothing here may change the run, the spend row, the list or the ledger.
    const updated = await tx
      .update(seoRuns)
      .set({
        status: failed ? "failed" : "done",
        // A failed run keeps what it was requested for, so the history still says where it was to search.
        result: failed ? (run.kind === "serp" ? { searched: (run.result as { searched?: unknown }).searched ?? null } : run.kind === "keyword_gap" ? { competitors: (run.result as { competitors?: unknown }).competitors ?? [] } : run.kind === "planner" ? run.result : {}) : result,
        error,
        note: resultNote,
        providerCostUsd: providerTotal.toFixed(6),
        chargedUsd: charged.toFixed(4),
        completedAt: now,
      })
      .where(and(eq(seoRuns.id, runId), eq(seoRuns.status, "running"), eq(seoRuns.startedAt, now)))
      .returning({ id: seoRuns.id });
    if (updated.length === 0) return false;
    if (snapshots.length > 0) {
      await tx.insert(seoDomainSnapshots).values(
        snapshots.map((s) => ({
          orgId: run.orgId,
          workspaceId: run.workspaceId,
          runId: run.id,
          domain: run.targetDomain!,
          countryIso: run.countryIso,
          languageCode: run.languageCode,
          kind: s.kind,
          payload: s.payload,
          providerCostUsd: s.providerCostUsd.toFixed(6),
        })),
      );
    }
    if (listRows && run.listId) {
      const saved = await tx.select({ id: seoSavedKeywords.id, keyword: seoSavedKeywords.keyword }).from(seoSavedKeywords).where(and(eq(seoSavedKeywords.listId, run.listId), eq(seoSavedKeywords.orgId, run.orgId)));
      for (const k of saved) {
        const row = listRows.get(k.keyword);
        if (row) await tx.update(seoSavedKeywords).set({ metrics: row, metricsAt: now }).where(eq(seoSavedKeywords.id, k.id));
      }
      await tx.update(seoKeywordLists).set({ updatedAt: now }).where(eq(seoKeywordLists.id, run.listId));
    }
    if (live) {
      if (run.spendId) await tx.update(platformDfsSpend).set({ costUsd: providerTotal.toFixed(4) }).where(eq(platformDfsSpend.id, run.spendId));
      await debit(tx, { orgId: run.orgId, reason: "scan", refId: `${{ serp: "seo_serp", list_metrics: "seo_list", domain: "seo_domain", competitor_suggest: "seo_competitors", keyword_gap: "seo_gap", planner: "seo_planner", business_search: "seo_businesses" }[run.kind]}:${run.id}`, microUsd: usdToMicro(charged), now });
    }
    await workerAudit(tx, run.orgId)({
      action: failed ? "seo.run.failed" : "seo.run.done",
      entityType: "workspace",
      entityId: run.workspaceId,
      before: null,
      after: { runId, kind: run.kind, chargedUsd: charged },
    });
    return true;
  });
  if (!settledByUs) return { outcome: "not_queued" };
  if (serpLine) console.log(serpLine); // one line per finished live check, after the commit; counts only, no customer text
  console.log(`[seo-runs] run ${runId} kind=${run.kind} source=${run.dataSource} byo=${byo} provider_usd=${providerTotal.toFixed(4)} charged_usd=${charged.toFixed(4)}`);
  return { outcome: failed ? "failed" : "done" };
}

/**
 * Safety net for runs the job never settled: a run still `queued` after sweepQueuedAfterMs (pg-boss gave up) or `running`
 * after sweepRunningAfterMs (the job died) is failed with charge 0, which releases its reservation, and its platform
 * spend row is settled to 0. Safe to run at any time.
 */
export async function sweepStaleSeoRuns(db: Db, opts: { now?: Date; orgIds?: string[] } = {}): Promise<{ failed: number }> {
  const now = opts.now ?? new Date();
  const queuedBefore = new Date(now.getTime() - SEO_RUNS.sweepQueuedAfterMs);
  const runningBefore = new Date(now.getTime() - SEO_RUNS.sweepRunningAfterMs);
  const stale = await db
    .select({ id: seoRuns.id })
    .from(seoRuns)
    .where(
      and(
        // Tests pass their own org so parallel files never sweep each other's runs; production passes nothing.
        opts.orgIds ? inArray(seoRuns.orgId, opts.orgIds) : undefined,
        or(
          and(eq(seoRuns.status, "queued"), lt(seoRuns.createdAt, queuedBefore)),
          and(eq(seoRuns.status, "running"), lt(sql`coalesce(${seoRuns.startedAt}, ${seoRuns.createdAt})`, sql`${runningBefore.toISOString()}::timestamptz`)),
        ),
      ),
    );
  let failed = 0;
  for (const { id } of stale) {
    await db.transaction(async (tx) => {
      const [r] = await tx.select().from(seoRuns).where(eq(seoRuns.id, id)).for("update");
      if (!r || (r.status !== "queued" && r.status !== "running")) return;
      await tx.update(seoRuns).set({ status: "failed", error: "stale", chargedUsd: "0", providerCostUsd: "0", completedAt: now }).where(eq(seoRuns.id, id));
      if (r.spendId) await tx.update(platformDfsSpend).set({ costUsd: "0" }).where(eq(platformDfsSpend.id, r.spendId));
      await workerAudit(tx, r.orgId)({ action: "seo.run.failed", entityType: "workspace", entityId: r.workspaceId, before: null, after: { runId: id, reason: "stale" } });
      failed++;
    });
  }
  return { failed };
}
