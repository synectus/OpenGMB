import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { gridConfigs, locations, seoDomainSnapshots, seoRuns, seoSites, type Db, type Tx } from "@opengmb/db";
import { AccessError, authorize, type Actor } from "../actor";
import { DFS_COUNTRY_LOCATIONS } from "../config/dfs-locations";
import { SEO_PRICES, SEO_SITES } from "../config/seo";
import { orgDfsMode } from "../geogrid/drivers/source";
import { CoreError } from "../errors";
import { enqueueJob } from "../jobs";
import { roleHasPermission } from "../permissions";
import { defineAction } from "../registry";
import { competitorsOut, readCompetitors } from "../seo/competitors/read";
import { findCached } from "../seo/runs/find-cached";
import { domainCacheKey, domainEstimateUsd } from "../seo/runs/estimate";
import { SEO_RUNS_QUEUE } from "../seo/runs/run";
import { loadWorkspace, priceInfo, priceLine, priceOf, priceOut, reserveSpend } from "../seo/runs/shared";
import { normalizeSiteDomain } from "../seo/sites/domain";
import { detachSiteRankTracker } from "../seo/rank/checks";
import { loadRankView, rankOut } from "../seo/rank/read";
import { geogridDrivers } from "./geogrid";
import { compareRankedKeywords, compareTopPages, type DomainOverview, type RankedKeyword, type TopPage } from "../seo/sites/map";

/** A stored snapshot's rows in the current order: a result stored before FX2 (or by any older rule) is read the same way as a new one. */
const sorted = <T>(p: { total: number; items: T[] } | null, cmp: (a: T, b: T) => number) => (p ? { ...p, items: p.items.slice().sort(cmp) } : null);

const COUNTRIES = Object.keys(DFS_COUNTRY_LOCATIONS.codes) as [string, ...string[]];
export type SiteRow = typeof seoSites.$inferSelect;

const keyOf = (s: Pick<SiteRow, "workspaceId" | "domain" | "countryIso" | "languageCode">) => domainCacheKey(s);

/** A site of this organization, with the caller's permission checked for its workspace. */
export async function loadSite(tx: Tx | Db, actor: Actor, siteId: string, permission: "geogrid:read" | "geogrid:manage"): Promise<SiteRow> {
  const [s] = await tx.select().from(seoSites).where(and(eq(seoSites.id, siteId), eq(seoSites.orgId, actor.orgId)));
  if (!s) throw new AccessError("NOT_FOUND", "Site not found", { reason: "not_found_in_workspace", resource: "site" });
  authorize(actor, permission, { workspaceId: s.workspaceId });
  return s;
}

async function quoteOf(tx: Tx, actor: Actor, site: SiteRow) {
  const now = new Date();
  const { byo, source } = await orgDfsMode(tx, actor.orgId);
  const cached = await findCached(tx, actor.orgId, keyOf(site), now, source);
  const price = await priceOf(tx, actor.orgId, domainEstimateUsd(), byo);
  return priceInfo(tx, actor, { ...price, cached, source, byo, sourceUrls: [SEO_PRICES.labs.sourceUrl], verifiedOn: SEO_PRICES.labs.verifiedOn, now });
}

const siteOut = z.object({ id: z.string(), workspaceId: z.string(), locationId: z.string().nullable(), domain: z.string(), countryIso: z.string(), createdAt: z.string() });
const shapeSite = (s: SiteRow) => ({ id: s.id, workspaceId: s.workspaceId, locationId: s.locationId, domain: s.domain, countryIso: s.countryIso, createdAt: s.createdAt.toISOString() });

const overviewOut = z.object({
  etv: z.number(),
  keywords: z.number(),
  bands: z.object({ top3: z.number(), p4to10: z.number(), p11to20: z.number(), p21to100: z.number() }),
  newKeywords: z.number(),
  lostKeywords: z.number(),
});
const rankedKeywordOut = z.object({
  keyword: z.string(),
  position: z.number(),
  searchVolume: z.number().nullable(),
  url: z.string().nullable(),
  etv: z.number().nullable(),
  difficulty: z.number().nullable(),
  intent: z.string().nullable(),
  isNew: z.boolean(),
});
const topPageOut = z.object({ url: z.string(), etv: z.number(), keywords: z.number(), top3: z.number() });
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
  byo: z.boolean(),
  /** True when a refresh now would be free (a stored result inside 7 days, or one still working). */
  cached: z.boolean(),
  /** Snapshot kinds that could not be loaded in a partial run. */
  missing: z.array(z.string()),
  overview: overviewOut.nullable(),
  rankedKeywords: z.object({ total: z.number(), items: z.array(rankedKeywordOut) }).nullable(),
  topPages: z.object({ total: z.number(), items: z.array(topPageOut) }).nullable(),
});
const listItemOut = siteOut.extend({ lastCheckedAt: z.string().nullable(), etv: z.number().nullable() });
const pendingOut = z.object({ runId: z.string(), status: z.enum(["queued", "running"]), startedAt: z.string().nullable() });
const failedOut = z.object({ runId: z.string(), createdAt: z.string(), error: z.string().nullable() });

type RunRow = typeof seoRuns.$inferSelect;

export const seoSitesGet = defineAction({
  name: "seo.sites.get",
  description:
    "Read the websites (sites) saved for a client. Give exactly one of workspaceId or siteId. workspaceId: the workspace's sites with domain, country, last check date and estimated monthly organic visits; add domain (a web address or domain) to look up only that site. siteId: one site with its latest result (the newest finished check, even while a newer one runs): estimated monthly organic visits from Google (an estimate from DataForSEO, updated weekly), the number of keywords it ranks for and how many are in the top 3, 4 to 10, 11 to 20 and 21 to 100, the top 100 ranked keywords by estimated traffic and the top 50 pages; pending (a check that is queued or running now, else null); failed (the newest check failed, else null); the last 10 checks; and quote, the price of a check: chargedUsd in whole cents, 0 when a stored result under 7 days old (24 hours when it is partial) is reused or the organization's own DataForSEO key pays. quote and every chargedUsd are null without geogrid:cost (owner, admin, manager). Add view \"competitors\" (with siteId) to read instead the site's competitor websites (not the Business Profile competitors of geogrid.competitors): the list, the latest suggestions (domain, shared keywords, average position, estimated visits, added), and the latest keyword gap (keywords where at least one competitor is in Google's top 10 and the site is not, with monthly searches, difficulty, each competitor's position, not in the top 10 or not known, and the site's own position when it is 11 to 100), each with pending, failed and its quote (null without geogrid:cost); the other fields are then empty. Reads stored data only. With siteId and view \"rank\" it also returns rank, the site's Google rank tracker (set up with seo.rank.save): the tracker (keywords, city, schedule, active, next check), quote (price of one check and projected monthly charge, null without geogrid:cost), checks (the last 90 days with share of voice, an estimate of visibility from positions and search volume, not real traffic), keywords (latest and previous organic position, change and a history of one reading a day for the last days, default 30, max 90) and pending (a check is running); rank is null otherwise. Needs geogrid:read.",
  input: z.object({ workspaceId: z.uuid().optional(), siteId: z.uuid().optional(), domain: z.string().trim().min(1).max(300).optional(), view: z.enum(["overview", "competitors", "rank"]).optional(), days: z.number().int().min(1).max(90).optional() }),
  output: z.object({
    sites: z.array(listItemOut),
    site: siteOut.nullable(),
    latest: latestOut.nullable(),
    pending: pendingOut.nullable(),
    failed: failedOut.nullable(),
    history: z.array(historyOut),
    quote: priceOut.nullable(),
    rank: rankOut.nullable(),
    /** Only with view "competitors" (and siteId); null otherwise. */
    competitors: competitorsOut.nullable(),
  }),
  permission: "geogrid:read",
  kind: "read",
  async handler({ tx, actor }, input) {
    if (!!input.siteId === !!input.workspaceId) throw new CoreError("INVALID_INPUT", "Give exactly one of workspaceId or siteId");
    if (input.domain && !input.workspaceId) throw new CoreError("INVALID_INPUT", "domain goes with workspaceId");
    if (input.view === "competitors" && !input.siteId) throw new CoreError("INVALID_INPUT", "view competitors goes with siteId");
    const showMoney = roleHasPermission(actor.role, "geogrid:cost");
    const { source } = await orgDfsMode(tx, actor.orgId);
    const charged = (r: RunRow) => (showMoney ? Number(r.chargedUsd ?? 0) : null);
    const shapeRun = (r: RunRow) => ({
      runId: r.id,
      status: r.status,
      note: r.note,
      error: r.error,
      createdAt: r.createdAt.toISOString(),
      completedAt: r.completedAt ? r.completedAt.toISOString() : null,
      chargedUsd: charged(r),
    });

    if (input.workspaceId) {
      await loadWorkspace(tx, actor, input.workspaceId, "geogrid:read");
      const filters = [eq(seoSites.orgId, actor.orgId), eq(seoSites.workspaceId, input.workspaceId)];
      if (input.domain) {
        const d = normalizeSiteDomain(input.domain);
        if (!d.ok) return { sites: [], site: null, latest: null, pending: null, failed: null, history: [], quote: null, rank: null, competitors: null };
        filters.push(eq(seoSites.domain, d.domain));
      }
      const base = tx.select().from(seoSites).where(and(...filters)).orderBy(desc(seoSites.createdAt));
      const rows = input.domain ? await base.limit(1) : await base;
      // A fixed number of queries however many sites: the sites, the newest finished run of each, then their overview snapshots.
      const keys = rows.map(keyOf);
      const runs: RunRow[] = keys.length
        ? await tx
            .selectDistinctOn([seoRuns.cacheKey])
            .from(seoRuns)
            .where(and(eq(seoRuns.orgId, actor.orgId), eq(seoRuns.kind, "domain"), inArray(seoRuns.cacheKey, keys), eq(seoRuns.dataSource, source), eq(seoRuns.status, "done")))
            .orderBy(seoRuns.cacheKey, desc(seoRuns.createdAt))
        : [];
      const runByKey = new Map(runs.map((r) => [r.cacheKey, r]));
      const snaps = runs.length
        ? await tx
            .select({ runId: seoDomainSnapshots.runId, payload: seoDomainSnapshots.payload })
            .from(seoDomainSnapshots)
            .where(and(inArray(seoDomainSnapshots.runId, runs.map((r) => r.id)), eq(seoDomainSnapshots.orgId, actor.orgId), eq(seoDomainSnapshots.kind, "overview")))
        : [];
      const etvByRun = new Map(snaps.map((x) => [x.runId, (x.payload as { overview: DomainOverview | null }).overview?.etv ?? null]));
      const out = rows.map((s) => {
        const run = runByKey.get(keyOf(s));
        return { ...shapeSite(s), lastCheckedAt: run?.completedAt ? run.completedAt.toISOString() : null, etv: run ? (etvByRun.get(run.id) ?? null) : null };
      });
      return { sites: out, site: null, latest: null, pending: null, failed: null, history: [], quote: null, rank: null, competitors: null };
    }

    const site = await loadSite(tx, actor, input.siteId!, "geogrid:read");
    if (input.view === "competitors") return { sites: [], site: shapeSite(site), latest: null, pending: null, failed: null, history: [], quote: null, rank: null, competitors: await readCompetitors(tx, actor, site) };
    const key = keyOf(site);
    // History is the site's checks of any data source: a switch between the organization's own key and ours hides nothing.
    const runs = await tx
      .select()
      .from(seoRuns)
      .where(and(eq(seoRuns.orgId, actor.orgId), eq(seoRuns.kind, "domain"), eq(seoRuns.cacheKey, key)))
      .orderBy(desc(seoRuns.createdAt))
      .limit(SEO_SITES.historyShown);
    // The newest check that HAS a result, whatever is running or failed after it.
    const [newest] = await tx
      .select()
      .from(seoRuns)
      .where(and(eq(seoRuns.orgId, actor.orgId), eq(seoRuns.kind, "domain"), eq(seoRuns.cacheKey, key), eq(seoRuns.dataSource, source), eq(seoRuns.status, "done")))
      .orderBy(desc(seoRuns.createdAt))
      .limit(1);
    // Pending and failed describe the current data source only, as latest and the cache do; history keeps every source.
    const top = runs.find((r) => r.dataSource === source);
    const pending = top && (top.status === "queued" || top.status === "running") ? { runId: top.id, status: top.status, startedAt: top.startedAt ? top.startedAt.toISOString() : null } : null;
    const failed = top?.status === "failed" ? { runId: top.id, createdAt: top.createdAt.toISOString(), error: top.error } : null;
    const now = new Date();
    const hit = await findCached(tx, actor.orgId, key, now, source);
    let latest: z.output<typeof latestOut> | null = null;
    if (newest) {
      const snaps = await tx.select().from(seoDomainSnapshots).where(and(eq(seoDomainSnapshots.runId, newest.id), eq(seoDomainSnapshots.orgId, actor.orgId)));
      const payload = <T>(kind: string) => (snaps.find((x) => x.kind === kind)?.payload as T | undefined) ?? null;
      latest = {
        ...shapeRun(newest),
        byo: newest.byo,
        cached: !!hit,
        missing: ((newest.result as { missing?: string[] }).missing ?? []).slice(),
        overview: payload<{ overview: DomainOverview | null }>("overview")?.overview ?? null,
        rankedKeywords: sorted(payload<{ total: number; items: RankedKeyword[] }>("ranked_keywords"), compareRankedKeywords),
        topPages: sorted(payload<{ total: number; items: TopPage[] }>("top_pages"), compareTopPages),
      };
    }
    const rank = input.view === "rank" ? await loadRankView(tx, actor, { site, drivers: geogridDrivers(), days: input.days }) : null;
    return { sites: [], site: shapeSite(site), latest, pending, failed, history: runs.map(shapeRun), quote: showMoney ? await quoteOf(tx, actor, site) : null, rank, competitors: null };
  },
});

export const seoSitesSave = defineAction({
  name: "seo.sites.save",
  description:
    "Save a client's website (site) so it can be checked: give the workspace, the website (a web address or domain such as example.com; the www prefix, path and port are dropped, subdomains are kept) and the country whose Google results matter. Optionally link a location of the workspace. Saving a website that is already saved returns the existing site (created false), unless the country differs from the saved one (refused: remove the site to change the country). A workspace can have at most 50 sites. Free; it does not run a check (seo.sites.refresh does). The country is fixed at creation. Needs geogrid:manage (owner, admin, manager).",
  input: z.object({ workspaceId: z.uuid(), domain: z.string().trim().min(3).max(300), countryIso: z.enum(COUNTRIES), locationId: z.uuid().optional() }),
  output: z.object({ siteId: z.string(), domain: z.string(), created: z.boolean() }),
  permission: "geogrid:manage",
  kind: "write",
  async handler({ tx, actor, audit }, input) {
    await loadWorkspace(tx, actor, input.workspaceId, "geogrid:manage");
    const d = normalizeSiteDomain(input.domain);
    if (!d.ok) throw new CoreError("INVALID_INPUT", d.reason);
    if (input.locationId) {
      const [loc] = await tx.select({ id: locations.id }).from(locations).where(and(eq(locations.id, input.locationId), eq(locations.orgId, actor.orgId), eq(locations.workspaceId, input.workspaceId)));
      if (!loc) throw new CoreError("NOT_FOUND", "Location not found");
    }
    // One save at a time per workspace, so the site limit cannot be raced past.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('seo.sites:' || ${input.workspaceId}))`);
    const [existing] = await tx.select().from(seoSites).where(and(eq(seoSites.workspaceId, input.workspaceId), eq(seoSites.domain, d.domain)));
    if (existing) {
      // A later refresh would pay for the stored country, so a different one is refused, not silently ignored.
      if (existing.countryIso !== input.countryIso) throw new CoreError("INVALID_INPUT", `This site is already saved for ${existing.countryIso}. Remove it to change the country.`);
      if (existing.locationId === null && input.locationId) await tx.update(seoSites).set({ locationId: input.locationId, updatedAt: new Date() }).where(eq(seoSites.id, existing.id));
      await audit({ action: "seo.sites.saved", entityType: "workspace", entityId: input.workspaceId, before: null, after: { siteId: existing.id, domain: existing.domain, created: false } });
      return { siteId: existing.id, domain: existing.domain, created: false };
    }
    const [{ c } = { c: 0 }] = await tx.select({ c: count() }).from(seoSites).where(eq(seoSites.workspaceId, input.workspaceId));
    if (Number(c) >= SEO_SITES.maxSitesPerWorkspace) throw new CoreError("INVALID_INPUT", `A workspace can have at most ${SEO_SITES.maxSitesPerWorkspace} sites`);
    const [site] = await tx
      .insert(seoSites)
      .values({ orgId: actor.orgId, workspaceId: input.workspaceId, locationId: input.locationId ?? null, domain: d.domain, countryIso: input.countryIso, languageCode: SEO_SITES.languageCode, createdBy: actor.userId })
      .returning({ id: seoSites.id });
    await audit({ action: "seo.sites.saved", entityType: "workspace", entityId: input.workspaceId, before: null, after: { siteId: site!.id, domain: d.domain, countryIso: input.countryIso } });
    return { siteId: site!.id, domain: d.domain, created: true };
  },
});

export const seoSitesRemove = defineAction({
  name: "seo.sites.remove",
  description:
    "Remove a saved website (site). Its past checks stay in the history of charges. Free, but it deletes the site and cannot be undone; saving the same website again within 7 days shows the stored result again. Needs geogrid:manage (owner, admin, manager).",
  input: z.object({ siteId: z.uuid() }),
  output: z.object({ removed: z.boolean() }),
  permission: "geogrid:manage",
  kind: "write",
  async handler({ tx, actor, audit }, input) {
    const site = await loadSite(tx, actor, input.siteId, "geogrid:manage");
    // SEO7: stop the site's rank tracker first (queued searches cancelled at no cost, running ones settle), so no run vanishes undebited.
    const [tracker] = await tx.select({ id: gridConfigs.id }).from(gridConfigs).where(and(eq(gridConfigs.orgId, actor.orgId), eq(gridConfigs.kind, "site_rank"), eq(gridConfigs.siteId, site.id)));
    if (tracker) await detachSiteRankTracker(tx, { configId: tracker.id });
    await tx.delete(seoSites).where(eq(seoSites.id, site.id));
    await audit({ action: "seo.sites.removed", entityType: "workspace", entityId: site.workspaceId, before: { siteId: site.id, domain: site.domain }, after: null });
    return { removed: true };
  },
});

export const seoSitesRefresh = defineAction({
  name: "seo.sites.refresh",
  description:
    "Check a saved website with Google data from DataForSEO: estimated monthly organic visits, the keywords it ranks for with their position bands, the top 100 ranked keywords and the top 50 pages. Costs DataForSEO credit, charged to the organization's credit with its markup: maxChargeUsd is required and the call is refused when the current price is higher, so pass the price from seo.sites.get (quote). With the organization's own DataForSEO key OpenGMB charges nothing (maxChargeUsd 0 is enough). A check of the same website, country and workspace within 7 days returns the stored one at no cost. Results arrive asynchronously and are read with seo.sites.get. Needs geogrid:manage (owner, admin, manager).",
  input: z.object({ siteId: z.uuid(), maxChargeUsd: z.number().min(0) }),
  output: z.object({ runId: z.string(), status: runStatus, cached: z.boolean(), chargedUsd: z.number() }),
  permission: "geogrid:manage",
  kind: "write",
  async preview(ctx, input) {
    const got = (await ctx.read("seo.sites.get", { siteId: input.siteId })) as { site: { domain: string; countryIso: string } | null; quote: z.output<typeof priceOut> | null };
    const e = got.quote;
    return { summary: `Domain overview for ${got.site?.domain ?? ""} (${got.site?.countryIso ?? ""}): ${e ? priceLine(e, input.maxChargeUsd) : "price not shown to your role"}`, diff: e };
  },
  async handler({ tx, db, actor, audit }, input) {
    const site = await loadSite(tx, actor, input.siteId, "geogrid:manage");
    const { byo, source } = await orgDfsMode(tx, actor.orgId);
    const now = new Date();
    const key = keyOf(site);
    let cached = await findCached(tx, actor.orgId, key, now, source);
    if (!cached) {
      // Two identical requests at once: the second waits here, then finds the first one's run and reuses it.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('seo.domain:' || ${key}))`);
      cached = await findCached(tx, actor.orgId, key, now, source);
    }
    if (cached) {
      await audit({ action: "seo.sites.reopened", entityType: "workspace", entityId: site.workspaceId, before: null, after: { runId: cached.id, siteId: site.id } });
      return { runId: cached.id, status: cached.status, cached: true, chargedUsd: 0 };
    }

    const { providerUsd, chargedUsd } = await priceOf(tx, actor.orgId, domainEstimateUsd(), byo);
    if (chargedUsd > input.maxChargeUsd + 1e-9) {
      throw new CoreError("INVALID_INPUT", `The price is now $${chargedUsd.toFixed(2)}. Check the estimate and try again.`);
    }
    // An own-key run (byo is stored on the run) takes no budget, credit or platform cap and leaves no spend row.
    const spendId = await reserveSpend(tx, db, actor, { source, byo, chargedUsd, providerUsd, kind: "seo_domain", now });
    const [run] = await tx
      .insert(seoRuns)
      .values({
        orgId: actor.orgId,
        workspaceId: site.workspaceId,
        locationId: site.locationId,
        siteId: site.id,
        kind: "domain",
        countryIso: site.countryIso,
        languageCode: site.languageCode,
        targetDomain: site.domain,
        cacheKey: key,
        dataSource: source,
        byo,
        status: "queued",
        estimateChargeUsd: chargedUsd.toFixed(4),
        providerEstimateUsd: providerUsd.toFixed(6),
        spendId,
        createdBy: actor.userId,
      })
      .returning({ id: seoRuns.id });
    await enqueueJob(tx, SEO_RUNS_QUEUE, { runId: run!.id });
    await audit({ action: "seo.sites.refreshed", entityType: "workspace", entityId: site.workspaceId, before: null, after: { siteId: site.id, domain: site.domain, estimateChargeUsd: chargedUsd } });
    return { runId: run!.id, status: "queued" as const, cached: false, chargedUsd: source === "live" && !byo ? chargedUsd : 0 };
  },
});
