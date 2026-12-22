import { and, eq, inArray, sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { z } from "zod";
import { dfsGeoLocations, gridConfigs, seoKeywordLists, seoSavedKeywords, siteRankChecks, type Tx } from "@opengmb/db";
import { DFS_COUNTRY_LOCATIONS } from "../config/dfs-locations";
import { GEOGRID_DEFAULTS, GEOGRID_SERP } from "../config/geogrid";
import { SEO_RANK } from "../config/seo";
import { CoreError } from "../errors";
import { hasByoKey } from "../geogrid/byo";
import { BudgetExceededError, estimateCostUsd, getGridBilling, PlatformCapExceededError } from "../geogrid/cost";
import { notifyBudgetExceeded } from "../geogrid/budget-alert";
import { queueReady } from "../jobs";
import { defineAction } from "../registry";
import { roleHasPermission } from "../permissions";
import { assertCountry } from "../seo/keywords/cities";
import { fixtureGeoRows } from "../seo/keywords/fixtures";
import { cancelQueuedSiteRuns, detachSiteRankTracker, requestSiteRankCheck } from "../seo/rank/checks";
import { normalizeRankKeywords } from "../seo/rank/keywords";
import { rankPrice, type RankSchedule } from "../seo/rank/price";
import { geogridDrivers } from "./geogrid";
import { loadSite } from "./seoSites";
import { normalizeSeed } from "../seo/keywords/estimate";
import { compareRankHistory, rankChangesOut } from "../seo/rank/changes";
import { loadKeywordReadings } from "../seo/rank/read";

/** The name of the foreign key from grid_configs.site_id to seo_sites, read from the schema. */
const FK_NAMES = getTableConfig(gridConfigs).foreignKeys.map((f) => ({ column: f.reference().columns[0]!.name, name: f.getName() }));
const SITE_FK_NAMES = FK_NAMES.filter((f) => f.column === "site_id" || f.column === "workspace_id").map((f) => f.name);

/**
 * True for a foreign-key violation (23503) of the site key or the workspace key: when a workspace delete commits under us the workspace and
 * its sites are both gone and Postgres may name either one first, so both mean "site not found". Organization and created_by keys are not.
 */
export function isSiteGoneError(e: unknown): boolean {
  const err = e as { code?: string; constraint_name?: string; cause?: { code?: string; constraint_name?: string } };
  const code = err.cause?.code ?? err.code;
  const name = err.cause?.constraint_name ?? err.constraint_name;
  return code === "23503" && !!name && SITE_FK_NAMES.includes(name);
}

const REFUSALS = {
  operator: "Search operators like site: are not allowed in tracked keywords",
  too_long: `A tracked keyword can have at most ${SEO_RANK.maxKeywordChars} characters`,
} as const;

/** The data source and key mode a check requested now would use, as requestGridRuns decides. */
async function rankMode(tx: Tx, orgId: string) {
  const byo = await hasByoKey(tx, orgId);
  return { byo, source: geogridDrivers().dataSource("dataforseo_serp", { byo }) };
}

/** What a tracker costs now. Sample data and an own key charge nothing; the live price is kept for the wording. */
async function priceNow(tx: Tx, orgId: string, keywords: number, schedule: RankSchedule) {
  const { byo, source } = await rankMode(tx, orgId);
  const billing = await getGridBilling(tx, orgId);
  const list = rankPrice({ keywords, schedule, markupPercent: billing.markupPercent, byo: false });
  const charged = byo || source !== "live" ? { ...list, perCheckUsd: 0, projectedMonthlyUsd: 0 } : list;
  return { byo, source, list, charged };
}

/** The SERP location code of a city of the country: the stored city list, or the sample list in sample mode. */
async function resolveCity(tx: Tx, p: { countryIso: string; name: string; source: string }): Promise<number | null> {
  const [stored] = await tx
    .select({ code: dfsGeoLocations.locationCode })
    .from(dfsGeoLocations)
    .where(and(eq(dfsGeoLocations.countryIso, p.countryIso), eq(dfsGeoLocations.locationName, p.name), inArray(dfsGeoLocations.locationType, [...SEO_RANK.location.cityTypes])))
    .limit(1);
  if (stored) return stored.code;
  if (p.source === "fixture") return fixtureGeoRows(p.countryIso).find((g) => g.location_name === p.name && (SEO_RANK.location.cityTypes as readonly string[]).includes(g.location_type))?.location_code ?? null;
  return null;
}

const usd = (n: number) => `$${n.toFixed(2)}`;
const schedEnum = z.enum(SEO_RANK.schedules);

const saveOut = z.object({
  keywordCount: z.number(),
  schedule: schedEnum.nullable(),
  active: z.boolean(),
  /** Null without geogrid:cost. Charged amounts: 0 for sample data and for the organization's own key. */
  projectedMonthlyUsd: z.number().nullable(),
  perCheckUsd: z.number().nullable(),
  added: z.number(),
  removed: z.boolean(),
  /** Keywords of an imported list that were left out, with the reason (at most 20 shown). */
  skipped: z.array(z.object({ keyword: z.string(), reason: z.enum(["operator", "too_long"]) })),
  skippedCount: z.number(),
});

export const seoRankSave = defineAction({
  name: "seo.rank.save",
  description:
    `Set up or change the Google rank tracker of a saved website (site): up to ${SEO_RANK.maxKeywords} keywords, one city of the site's country (city, as listed by seo.cities.search; null or omitted = the whole country), checked daily or weekly at 05:00 UTC. Organic results only, top ${GEOGRID_SERP.depth}. Each check costs one search per keyword, charged to the organization's credit with its markup when the data is live (about $${estimateCostUsd({ driverId: "dataforseo_serp", points: 1, keywordCount: 1, markupPercent: GEOGRID_DEFAULTS.markupPercent })} a keyword at the standard markup; free in sample mode and with the organization's own DataForSEO key). Change the keywords with keywords (replace all), add, remove or fromListId (every keyword of a keyword list of the same client); change city, schedule or active (false pauses: queued searches are cancelled at no cost and no further check runs, while a search already running finishes and is charged). removeTracker removes the tracker; searches already running finish and are charged, queued ones are cancelled at no cost. maxChargeUsd is the highest PROJECTED MONTHLY charge accepted per month, in dollars: it is required when the change creates the tracker, resumes it, adds keywords or moves it from weekly to daily, and the call is refused when the current projection is higher (read it from seo.sites.get with view "rank", quote). Keywords and city cannot be changed while a check is running (refused with a plain message; pause, resume, schedule and removal stay allowed). fromListId adds the list's valid keywords and reports the skipped ones (operators, too long) in skipped. It never runs a check: the first one is at the next 05:00 UTC, or call seo.rank.check. Results, positions and share of voice (an estimate of visibility from positions and search volume, not real traffic) are read with seo.sites.get view "rank". Needs geogrid:manage (owner, admin, manager).`,
  input: z.object({
    siteId: z.uuid(),
    keywords: z.array(z.string().max(300)).max(500).optional(),
    add: z.array(z.string().max(300)).max(500).optional(),
    remove: z.array(z.string().max(300)).max(500).optional(),
    fromListId: z.uuid().optional(),
    city: z.string().trim().min(1).max(200).nullable().optional(),
    schedule: schedEnum.optional(),
    active: z.boolean().optional(),
    removeTracker: z.literal(true).optional(),
    maxChargeUsd: z.number().min(0).optional(),
  }),
  output: saveOut,
  permission: "geogrid:manage",
  kind: "write",
  async preview(ctx, input) {
    const got = (await ctx.read("seo.sites.get", { siteId: input.siteId, view: "rank" })) as { site: { domain: string } | null; rank: { tracker: { keywords: string[]; schedule: string } | null; quote: { listPerCheckUsd: number; listMonthlyUsd: number; source: string; byo: boolean } | null } | null };
    const q = got.rank?.quote;
    const where = got.site?.domain ?? "";
    if (input.removeTracker) return { summary: `Remove the rank tracker of ${where}`, diff: null };
    const price = q ? (q.byo ? "billed by DataForSEO to your own account" : q.source === "live" ? `about ${usd(q.listMonthlyUsd)} a month at the current keyword count` : `free in ${q.source} mode (live: about ${usd(q.listMonthlyUsd)} a month)`) : "price not shown to your role";
    return { summary: `Rank tracker of ${where}: ${price}`, diff: q };
  },
  async handler({ tx, actor, audit }, input) {
    const site = await loadSite(tx, actor, input.siteId, "geogrid:manage");
    // One change at a time per site, so the one-tracker rule and the keyword cap cannot be raced past.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('seo.rank:' || ${site.id}))`);
    const [existing] = await tx
      .select()
      .from(gridConfigs)
      .where(and(eq(gridConfigs.orgId, actor.orgId), eq(gridConfigs.kind, "site_rank"), eq(gridConfigs.siteId, site.id)))
      .for("update");
    const showMoney = roleHasPermission(actor.role, "geogrid:cost");

    if (input.removeTracker) {
      if (!existing) return { keywordCount: 0, schedule: null, active: false, projectedMonthlyUsd: null, perCheckUsd: null, added: 0, removed: false, skipped: [], skippedCount: 0 };
      const { cancelled } = await detachSiteRankTracker(tx, { configId: existing.id });
      await audit({ action: "seo.rank.removed", entityType: "site", entityId: site.id, before: { siteId: site.id, keywords: existing.keywords.length }, after: { cancelledRuns: cancelled } });
      return { keywordCount: existing.keywords.length, schedule: existing.rankSchedule, active: false, projectedMonthlyUsd: null, perCheckUsd: null, added: 0, removed: true, skipped: [], skippedCount: 0 };
    }

    // L2: the runs of a check in flight search the tracker's CURRENT city and the check's volume snapshot belongs to its keywords, so
    // neither may change while one works. Pause, resume, schedule and removal stay allowed.
    const changesSearch = input.keywords !== undefined || input.add !== undefined || input.remove !== undefined || input.fromListId !== undefined || input.city !== undefined;
    if (existing && changesSearch) {
      const [working] = await tx.select({ id: siteRankChecks.id }).from(siteRankChecks).where(and(eq(siteRankChecks.configId, existing.id), eq(siteRankChecks.status, "running"))).limit(1);
      if (working) throw new CoreError("INVALID_INPUT", "A rank check is running. Change the keywords or the city when it has finished, in a few minutes.");
    }

    // The new keyword set. Normalised and de-duplicated by one key (normalizeSeed), the same one volumes and answers use.
    const current = existing?.keywords ?? [];
    const wanted: string[] = [...(input.keywords ?? []), ...(input.add ?? [])];
    let skipped: { keyword: string; reason: "operator" | "too_long" }[] = [];
    if (input.fromListId) {
      const [list] = await tx.select({ id: seoKeywordLists.id }).from(seoKeywordLists).where(and(eq(seoKeywordLists.id, input.fromListId), eq(seoKeywordLists.orgId, actor.orgId), eq(seoKeywordLists.workspaceId, site.workspaceId)));
      if (!list) throw new CoreError("NOT_FOUND", "Keyword list not found");
      const rows = await tx.select({ keyword: seoSavedKeywords.keyword }).from(seoSavedKeywords).where(and(eq(seoSavedKeywords.listId, list.id), eq(seoSavedKeywords.orgId, actor.orgId)));
      // An imported list adds its valid keywords and reports the ones left out; typed keywords are refused as a whole.
      const imported = normalizeRankKeywords(rows.map((r) => r.keyword));
      wanted.push(...imported.keywords);
      skipped = imported.refused;
    }
    const normalized = normalizeRankKeywords(wanted);
    if (normalized.refused.length > 0) throw new CoreError("INVALID_INPUT", REFUSALS[normalized.refused[0]!.reason]);
    const drop = new Set((input.remove ?? []).map(normalizeSeed));
    const merged = normalizeRankKeywords([...(input.keywords ? [] : current), ...normalized.keywords]).keywords.filter((k) => !drop.has(k));
    if (merged.length === 0) throw new CoreError("INVALID_INPUT", "A tracker needs at least one keyword. Use removeTracker to remove it.");
    if (merged.length > SEO_RANK.maxKeywords) throw new CoreError("INVALID_INPUT", `A tracker can have at most ${SEO_RANK.maxKeywords} keywords`);
    const baseSet = new Set(current);
    const added = merged.filter((k) => !baseSet.has(k)).length;

    const { source } = await rankMode(tx, actor.orgId);
    const countryIso = assertCountry(site.countryIso);
    let searchLocationCode = existing?.searchLocationCode ?? DFS_COUNTRY_LOCATIONS.codes[countryIso as keyof typeof DFS_COUNTRY_LOCATIONS.codes];
    let searchLocationName = existing?.searchLocationName ?? null;
    if (input.city !== undefined) {
      if (input.city === null) {
        searchLocationCode = DFS_COUNTRY_LOCATIONS.codes[countryIso as keyof typeof DFS_COUNTRY_LOCATIONS.codes];
        searchLocationName = null;
      } else {
        const code = await resolveCity(tx, { countryIso, name: input.city, source });
        if (code === null) throw new CoreError("INVALID_INPUT", "Pick a city from the list");
        searchLocationCode = code;
        searchLocationName = input.city;
      }
    }
    if (!searchLocationCode) throw new CoreError("INVALID_INPUT", "This country is not supported for rank tracking");
    const schedule: RankSchedule = input.schedule ?? existing?.rankSchedule ?? "daily";
    const active = input.active ?? existing?.active ?? true;

    // A change that starts or raises the recurring charge needs the caller's monthly maximum.
    const before = existing && existing.active && existing.rankSchedule ? await priceNow(tx, actor.orgId, existing.keywords.length, existing.rankSchedule) : null;
    const after = await priceNow(tx, actor.orgId, merged.length, schedule);
    const charging = active && (!before || after.charged.projectedMonthlyUsd > before.charged.projectedMonthlyUsd + 1e-9 || after.list.projectedMonthlyUsd > before.list.projectedMonthlyUsd + 1e-9);
    if (charging) {
      if (input.maxChargeUsd === undefined) throw new CoreError("INVALID_INPUT", "maxChargeUsd is required: pass the highest monthly charge you accept (see the price shown on the tracker).");
      if (after.charged.projectedMonthlyUsd > input.maxChargeUsd + 1e-9) {
        throw new CoreError("INVALID_INPUT", `The monthly price is now ${usd(after.charged.projectedMonthlyUsd)}. Check the price and try again.`);
      }
    }

    let cancelledOnPause = 0;
    if (existing) {
      // L3: pausing stops charges. Queued searches are cancelled at no cost; a search already running finishes and is charged (it was bought).
      if (existing.active && !active) cancelledOnPause = (await cancelQueuedSiteRuns(tx, { configId: existing.id, orgId: actor.orgId, reason: "cancelled: tracker paused" }));
      await tx
        .update(gridConfigs)
        .set({ keywords: merged, rankSchedule: schedule, active, searchLocationCode, searchLocationName, updatedAt: new Date() })
        .where(eq(gridConfigs.id, existing.id));
    } else {
      // A workspace delete that won the race removed the site under us: that is "not found", not a database error.
      await tx
        .insert(gridConfigs)
        .values({
          orgId: actor.orgId,
          workspaceId: site.workspaceId,
          kind: "site_rank",
          keywords: merged,
          gridSize: 1,
          radiusM: GEOGRID_SERP.coordinateRadius,
          targetName: site.domain,
          targetDomain: site.domain,
          driverId: "dataforseo_serp",
          // Always 'manual': a worker from before SEO7 selects every config whose schedule is not manual. The cadence is rank_schedule.
          schedule: "manual",
          rankSchedule: schedule,
          active,
          siteId: site.id,
          countryIso,
          searchLocationCode,
          searchLocationName,
          createdBy: actor.userId,
        })
        .catch((e: unknown) => {
          if (isSiteGoneError(e)) throw new CoreError("NOT_FOUND", "Site not found");
          throw e;
        });
    }
    await audit({
      action: existing ? "seo.rank.updated" : "seo.rank.created",
      entityType: "site",
      entityId: site.id,
      before: existing ? { keywords: existing.keywords.length, schedule: existing.rankSchedule, active: existing.active } : null,
      after: { keywords: merged.length, schedule, active, city: searchLocationName, projectedMonthlyUsd: after.charged.projectedMonthlyUsd, cancelledOnPause },
    });
    return {
      keywordCount: merged.length,
      schedule,
      active,
      projectedMonthlyUsd: showMoney ? after.charged.projectedMonthlyUsd : null,
      perCheckUsd: showMoney ? after.charged.perCheckUsd : null,
      added,
      removed: false,
      skipped: skipped.slice(0, 20),
      skippedCount: skipped.length,
    };
  },
});

export const seoRankCheck = defineAction({
  name: "seo.rank.check",
  description:
    `Check the rank tracker of a saved website (site) now: one Google search per keyword (organic results, top ${GEOGRID_SERP.depth}), run by the background worker; the results and the share of voice (an estimate of visibility from positions and search volume, not real traffic) arrive after a few minutes and are read with seo.sites.get view "rank". Costs one search per keyword, charged to the organization's credit with its markup when the data is live (free in sample mode and with the organization's own DataForSEO key). maxChargeUsd is required: the price of ONE check in dollars; the call is refused when the current price is higher (read it from seo.sites.get view "rank", quote.perCheckUsd). When a check is already running it is returned (reused true, nothing more is charged). A paused tracker cannot be checked: resume it with seo.rank.save. Refused with a plain message while the rank worker is starting up. Needs geogrid:manage (owner, admin, manager).`,
  input: z.object({ siteId: z.uuid(), maxChargeUsd: z.number().min(0) }),
  output: z.object({ checkId: z.string(), status: z.enum(["running", "done", "failed", "skipped"]), reused: z.boolean(), chargedUsd: z.number() }),
  permission: "geogrid:manage",
  kind: "write",
  async preview(ctx, input) {
    const got = (await ctx.read("seo.sites.get", { siteId: input.siteId, view: "rank" })) as { site: { domain: string } | null; rank: { quote: { listPerCheckUsd: number; perCheckUsd: number; source: string; byo: boolean } | null } | null };
    const q = got.rank?.quote;
    const price = q ? (q.byo ? "billed by DataForSEO to your own account" : q.source === "live" ? usd(q.perCheckUsd) : `free in ${q.source} mode (live: ${usd(q.listPerCheckUsd)})`) : "price not shown to your role";
    return { summary: `Rank check of ${got.site?.domain ?? ""}: ${price}`, diff: q };
  },
  async handler({ tx, db, actor, audit }, input) {
    const site = await loadSite(tx, actor, input.siteId, "geogrid:manage");
    const [config] = await tx
      .select()
      .from(gridConfigs)
      .where(and(eq(gridConfigs.orgId, actor.orgId), eq(gridConfigs.kind, "site_rank"), eq(gridConfigs.siteId, site.id)))
      // Locked: a pause, an edit or a removal that is running at the same time finishes first, so the price below is the price bought.
      .for("update");
    if (!config) throw new CoreError("NOT_FOUND", "This site has no rank tracker. Set one up first.");
    if (!config.active) throw new CoreError("INVALID_INPUT", "Resume the tracker first");
    const [running] = await tx.select().from(siteRankChecks).where(and(eq(siteRankChecks.configId, config.id), eq(siteRankChecks.status, "running"))).limit(1);
    if (running) {
      await audit({ action: "seo.rank.check_reused", entityType: "site_rank_check", entityId: running.id, before: null, after: { siteId: site.id } });
      return { checkId: running.id, status: running.status, reused: true, chargedUsd: 0 };
    }
    // Site runs go on a queue only a worker with SEO7 creates. Until it exists, buy nothing.
    if (!(await queueReady(tx, SEO_RANK.queue))) throw new CoreError("RATE_LIMITED", "Rank checks are starting up. Try again in a few minutes.");
    const p = await priceNow(tx, actor.orgId, config.keywords.length, config.rankSchedule ?? "daily");
    if (p.charged.perCheckUsd > input.maxChargeUsd + 1e-9) {
      throw new CoreError("INVALID_INPUT", `The price is now ${usd(p.charged.perCheckUsd)}. Check the price and try again.`);
    }
    try {
      const { check, reused } = await requestSiteRankCheck(tx, { configId: config.id, requestedBy: actor.userId, audit, drivers: geogridDrivers() });
      await audit({ action: "seo.rank.check_requested", entityType: "site_rank_check", entityId: check.id, before: null, after: { siteId: site.id, keywords: check.keywordCount, reused } });
      return { checkId: check.id, status: check.status, reused, chargedUsd: reused ? 0 : Number(check.chargeEstimateUsd) };
    } catch (e) {
      // The transaction rolls back on the error, so the owner notice is written on its own.
      if (e instanceof BudgetExceededError || e instanceof PlatformCapExceededError) {
        await db.transaction((t) => notifyBudgetExceeded(t, { orgId: actor.orgId, scope: e instanceof PlatformCapExceededError ? "platform" : "org", audit: false }));
      }
      throw e;
    }
  },
});


const CHANGES_SHOWN_MAX = 25;
/** A weekly tracker has a reading every 7 days: look back this much further than the window start to find its baseline. */
const BASELINE_SLACK_DAYS = 7;

export const seoRankChanges = defineAction({
  name: "seo.rank.changes",
  description:
    "Which tracked keywords of a saved website (site) went up or down in Google over the last N days (UTC days, default 7, max 90), from the stored readings of its rank tracker. Compares each keyword's organic position at the start of the window (the last reading on or before the day N days ago; a weekly tracker has one reading a week, so the start reading can be older: see fromDate) with its newest reading. The tracker's city and keywords can change without history being reset, so a comparison across such a change is not like for like. Totals come first (droppedCount, improvedCount, unchanged, notRanking, noComparison, stale); the lists show the biggest moves only: dropped (worse position, biggest loss first; a keyword that fell out of the top results comes first, toPosition null) and improved. stale = no reading inside the window (a paused tracker, or a weekly tracker between checks when days is under 7), left out. Position 1 is best; change is places gained (negative = lost). Reads stored data only: it never runs a check and costs nothing. tracked false means the site has no rank tracker. Find the siteId with seo.sites.get and the workspaceId. Needs geogrid:read.",
  input: z.object({ siteId: z.uuid(), days: z.number().int().min(1).max(90).optional() }),
  output: rankChangesOut,
  permission: "geogrid:read",
  kind: "read",
  async handler({ tx, actor }, input) {
    const site = await loadSite(tx, actor, input.siteId, "geogrid:read");
    const days = input.days ?? 7;
    const now = new Date();
    const cutoffDay = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
    const since = new Date(Date.parse(`${cutoffDay}T00:00:00Z`) - BASELINE_SLACK_DAYS * 86_400_000);
    const keywords = await loadKeywordReadings(tx, actor, { site, drivers: geogridDrivers(), since });
    const head = { site: { id: site.id, domain: site.domain }, days };
    if (!keywords) return { ...head, tracked: false, droppedCount: 0, improvedCount: 0, unchanged: 0, notRanking: 0, noComparison: 0, stale: 0, shownMax: CHANGES_SHOWN_MAX, dropped: [], improved: [] };
    return { ...head, tracked: true, ...compareRankHistory(keywords, { days, now, shownMax: CHANGES_SHOWN_MAX }) };
  },
});
