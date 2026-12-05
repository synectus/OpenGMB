import { and, count, desc, eq, gte, inArray, max, sql } from "drizzle-orm";
import { z } from "zod";
import { locations, seoKeywordLists, seoKeywordResearchRuns, seoRuns, seoSavedKeywords, type Db, type Tx } from "@opengmb/db";
import { AccessError, authorize, type Actor } from "../actor";
import { DFS_COUNTRY_LOCATIONS } from "../config/dfs-locations";
import { SEO_LISTS, SEO_PRICES, SEO_RUNS } from "../config/seo";
import { CoreError } from "../errors";
import { orgDfsMode, type RankSource } from "../geogrid/drivers/source";
import { enqueueJob } from "../jobs";
import { roleHasPermission } from "../permissions";
import { defineAction } from "../registry";
import { cityExists } from "../seo/keywords/cities";
import { normalizeSeed } from "../seo/keywords/estimate";
import { fixtureGeoRows } from "../seo/keywords/fixtures";
import { listCacheKey, listEstimateUsd } from "../seo/runs/estimate";
import { SEO_RUNS_QUEUE } from "../seo/runs/run";
import { loadWorkspace, priceInfo, priceLine, priceOf, priceOut, reserveSpend } from "../seo/runs/shared";

const COUNTRIES = Object.keys(DFS_COUNTRY_LOCATIONS.codes) as [string, ...string[]];

type ListRow = typeof seoKeywordLists.$inferSelect;

/** A list of this organization, with the caller's permission checked for its workspace. */
async function loadList(tx: Tx | Db, actor: Actor, listId: string, permission: "geogrid:read" | "geogrid:manage"): Promise<ListRow> {
  const [l] = await tx.select().from(seoKeywordLists).where(and(eq(seoKeywordLists.id, listId), eq(seoKeywordLists.orgId, actor.orgId)));
  if (!l) throw new AccessError("NOT_FOUND", "List not found", { reason: "not_found_in_workspace", resource: "list" });
  authorize(actor, permission, { workspaceId: l.workspaceId });
  return l;
}

async function keywordsOf(tx: Tx | Db, listId: string) {
  return tx.select().from(seoSavedKeywords).where(eq(seoSavedKeywords.listId, listId)).orderBy(seoSavedKeywords.keyword);
}

/** A complete refresh of this keyword set inside the cache window, or one still in flight, so a double click buys one run. */
async function findCached(tx: Tx | Db, orgId: string, key: string, now: Date, source: RankSource) {
  const since = new Date(now.getTime() - SEO_LISTS.cacheDays * 86_400_000);
  const inFlightSince = new Date(now.getTime() - SEO_RUNS.sweepQueuedAfterMs);
  const candidates = await tx
    .select({ id: seoRuns.id, status: seoRuns.status, createdAt: seoRuns.createdAt, note: seoRuns.note })
    .from(seoRuns)
    .where(and(eq(seoRuns.orgId, orgId), eq(seoRuns.kind, "list_metrics"), eq(seoRuns.cacheKey, key), inArray(seoRuns.status, ["done", "queued", "running"]), eq(seoRuns.dataSource, source), gte(seoRuns.createdAt, since)))
    .orderBy(desc(seoRuns.createdAt))
    .limit(10);
  return candidates.find((c) => (c.status === "done" ? c.note === null : c.createdAt >= inFlightSince)) ?? null;
}

async function refreshPrice(tx: Tx, actor: Actor, list: ListRow, rows: { id: string }[]) {
  const keywords = rows;
  const rowIds = rows.map((r) => r.id);
  const now = new Date();
  const { byo, source } = await orgDfsMode(tx, actor.orgId);
  const cached = await findCached(tx, actor.orgId, listCacheKey({ listId: list.id, rowIds }), now, source);
  const price = await priceOf(tx, actor.orgId, listEstimateUsd({ keywords: keywords.length, city: !!list.cityLocationName }), byo);
  return priceInfo(tx, actor, {
    ...price,
    cached,
    source,
    byo,
    sourceUrls: list.cityLocationName ? [SEO_PRICES.labs.sourceUrl, SEO_PRICES.googleAdsLive.sourceUrl] : [SEO_PRICES.labs.sourceUrl],
    verifiedOn: SEO_PRICES.labs.verifiedOn,
    now,
  });
}

const listOut = z.object({
  id: z.string(),
  workspaceId: z.string(),
  locationId: z.string().nullable(),
  name: z.string(),
  countryIso: z.string(),
  city: z.string().nullable(),
  keywordCount: z.number(),
  /** The newest time any keyword's numbers were refreshed or copied; null when none have numbers. */
  refreshedAt: z.string().nullable(),
});
const keywordOut = z.object({ keyword: z.string(), metrics: z.record(z.string(), z.unknown()).nullable(), metricsAt: z.string().nullable() });

const shapeList = (l: ListRow, keywordCount: number, refreshedAt: Date | null) => ({
  id: l.id,
  workspaceId: l.workspaceId,
  locationId: l.locationId,
  name: l.name,
  countryIso: l.countryIso,
  city: l.cityLocationName,
  keywordCount,
  refreshedAt: refreshedAt ? refreshedAt.toISOString() : null,
});

export const seoListsGet = defineAction({
  name: "seo.lists.get",
  description:
    "Read saved keyword lists. Give exactly one of workspaceId (the workspace's lists with keyword counts and when numbers were last refreshed) or listId (one list with every keyword and its numbers: national volume, keyword difficulty, intent, CPC and, for a list with a city, the city's monthly volume; the run now working on a refresh, if any; and the refresh price: chargedUsd in whole cents, 0 when a stored refresh under 7 days old is reused or the organization's own DataForSEO key pays). The refresh price is null without geogrid:cost (owner, admin, manager). Reads stored data only. Needs geogrid:read.",
  input: z.object({ workspaceId: z.uuid().optional(), listId: z.uuid().optional() }),
  output: z.object({
    lists: z.array(listOut),
    list: listOut.nullable(),
    keywords: z.array(keywordOut),
    activeRun: z.object({ id: z.string(), status: z.enum(["queued", "running"]) }).nullable(),
    refresh: priceOut.nullable(),
  }),
  permission: "geogrid:read",
  kind: "read",
  async handler({ tx, actor }, input) {
    if (!!input.listId === !!input.workspaceId) throw new CoreError("INVALID_INPUT", "Give exactly one of workspaceId or listId");
    if (input.workspaceId) {
      await loadWorkspace(tx, actor, input.workspaceId, "geogrid:read");
      const lists = await tx
        .select({ l: seoKeywordLists, n: count(seoSavedKeywords.id), at: max(seoSavedKeywords.metricsAt) })
        .from(seoKeywordLists)
        .leftJoin(seoSavedKeywords, eq(seoSavedKeywords.listId, seoKeywordLists.id))
        .where(and(eq(seoKeywordLists.orgId, actor.orgId), eq(seoKeywordLists.workspaceId, input.workspaceId)))
        .groupBy(seoKeywordLists.id)
        .orderBy(desc(seoKeywordLists.updatedAt));
      return { lists: lists.map((r) => shapeList(r.l, Number(r.n), r.at)), list: null, keywords: [], activeRun: null, refresh: null };
    }
    const list = await loadList(tx, actor, input.listId!, "geogrid:read");
    const kws = await keywordsOf(tx, list.id);
    const [active] = await tx
      .select({ id: seoRuns.id, status: seoRuns.status })
      .from(seoRuns)
      .where(and(eq(seoRuns.orgId, actor.orgId), eq(seoRuns.listId, list.id), eq(seoRuns.kind, "list_metrics"), inArray(seoRuns.status, ["queued", "running"])))
      .orderBy(desc(seoRuns.createdAt))
      .limit(1);
    const showMoney = roleHasPermission(actor.role, "geogrid:cost");
    const at = kws.reduce<Date | null>((m, k) => (k.metricsAt && (!m || k.metricsAt > m) ? k.metricsAt : m), null);
    return {
      lists: [],
      list: shapeList(list, kws.length, at),
      keywords: kws.map((k) => ({ keyword: k.keyword, metrics: (k.metrics as Record<string, unknown> | null) ?? null, metricsAt: k.metricsAt ? k.metricsAt.toISOString() : null })),
      activeRun: active ? { id: active.id, status: active.status as "queued" | "running" } : null,
      refresh: showMoney && kws.length > 0 ? await refreshPrice(tx, actor, list, kws) : null,
    };
  },
});

const keywordIn = z.string().trim().min(1).max(80);

export const seoListsSave = defineAction({
  name: "seo.lists.save",
  description:
    "Save keywords to a named list for one client (workspace) and one market (country and optional city). Give exactly one of listId (add to that list) or newList {name, countryIso, city?, locationId?}. With fromRunId (a keyword research run of the same workspace and the same place as the list) the keywords' numbers are copied from that run for free; without it the keywords are saved without numbers until the list is refreshed. At most 200 keywords per list and 50 lists per workspace; list names are unique per workspace ignoring case. rename changes the name of an existing list (keywords may then be empty). Free. Needs geogrid:manage (owner, admin, manager).",
  input: z.object({
    workspaceId: z.uuid(),
    listId: z.uuid().optional(),
    newList: z.object({ name: z.string().trim().min(1).max(80), countryIso: z.enum(COUNTRIES), city: z.string().trim().min(2).max(200).optional(), locationId: z.uuid().optional() }).optional(),
    keywords: z.array(keywordIn).max(SEO_LISTS.maxKeywords).default([]),
    fromRunId: z.uuid().optional(),
    rename: z.string().trim().min(1).max(80).optional(),
  }),
  output: z.object({ listId: z.string(), added: z.number(), total: z.number() }),
  permission: "geogrid:manage",
  kind: "write",
  async handler({ tx, actor, audit }, input) {
    if (!!input.listId === !!input.newList) throw new CoreError("INVALID_INPUT", "Give exactly one of listId or newList");
    if (input.keywords.length === 0 && !(input.listId && input.rename)) throw new CoreError("INVALID_INPUT", "Give at least one keyword");
    await loadWorkspace(tx, actor, input.workspaceId, "geogrid:manage");
    // One save at a time per workspace, so the name and size limits cannot be raced past.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('seo.lists:' || ${input.workspaceId}))`);
    const nameTaken = async (name: string, exceptId?: string) => {
      const rows = await tx.select({ id: seoKeywordLists.id }).from(seoKeywordLists).where(and(eq(seoKeywordLists.workspaceId, input.workspaceId), sql`lower(${seoKeywordLists.name}) = lower(${name})`));
      return rows.some((r) => r.id !== exceptId);
    };

    let list: ListRow;
    if (input.listId) {
      list = await loadList(tx, actor, input.listId, "geogrid:manage");
      if (list.workspaceId !== input.workspaceId) throw new CoreError("NOT_FOUND", "List not found");
      if (input.rename && input.rename !== list.name) {
        if (await nameTaken(input.rename, list.id)) throw new CoreError("INVALID_INPUT", "A list with this name already exists");
        list = (await tx.update(seoKeywordLists).set({ name: input.rename, updatedAt: new Date() }).where(eq(seoKeywordLists.id, list.id)).returning())[0]!;
      }
    } else {
      const n = input.newList!;
      if (await nameTaken(n.name)) throw new CoreError("INVALID_INPUT", "A list with this name already exists");
      const [{ c } = { c: 0 }] = await tx.select({ c: count() }).from(seoKeywordLists).where(eq(seoKeywordLists.workspaceId, input.workspaceId));
      if (Number(c) >= SEO_LISTS.maxListsPerWorkspace) throw new CoreError("INVALID_INPUT", `A workspace can have at most ${SEO_LISTS.maxListsPerWorkspace} lists`);
      if (n.locationId) {
        const [loc] = await tx.select({ id: locations.id }).from(locations).where(and(eq(locations.id, n.locationId), eq(locations.orgId, actor.orgId), eq(locations.workspaceId, input.workspaceId)));
        if (!loc) throw new CoreError("NOT_FOUND", "Location not found");
      }
      if (n.city) {
        const { source } = await orgDfsMode(tx, actor.orgId);
        const known = (await cityExists(tx, { countryIso: n.countryIso, name: n.city })) || (source === "fixture" && fixtureGeoRows(n.countryIso).some((g) => g.location_name === n.city));
        if (!known) throw new CoreError("INVALID_INPUT", "Pick a city from the list");
      }
      list = (await tx
        .insert(seoKeywordLists)
        .values({ orgId: actor.orgId, workspaceId: input.workspaceId, locationId: n.locationId ?? null, name: n.name, countryIso: n.countryIso, cityLocationName: n.city ?? null, languageCode: "en", createdBy: actor.userId })
        .returning())[0]!;
    }

    // Numbers copied from a finished research run of the same workspace and place.
    let copied = new Map<string, Record<string, unknown>>();
    let copiedAt: Date | null = null;
    if (input.fromRunId) {
      const [run] = await tx.select().from(seoKeywordResearchRuns).where(and(eq(seoKeywordResearchRuns.id, input.fromRunId), eq(seoKeywordResearchRuns.orgId, actor.orgId), eq(seoKeywordResearchRuns.workspaceId, input.workspaceId)));
      if (!run) throw new CoreError("NOT_FOUND", "Search not found");
      if (run.status !== "done") throw new CoreError("INVALID_INPUT", "That search has not finished");
      // Sample numbers are never copied into a live list, nor live numbers into a sample one.
      if (run.dataSource !== (await orgDfsMode(tx, actor.orgId)).source) throw new CoreError("INVALID_INPUT", "That search was made with a different data source than this list now uses");
      if (run.countryIso !== list.countryIso || (run.cityLocationName ?? null) !== (list.cityLocationName ?? null)) {
        throw new CoreError("INVALID_INPUT", "This search is for a different place than the list");
      }
      copied = new Map((run.rows as { keyword: string }[]).map((r) => [normalizeSeed(r.keyword), r as unknown as Record<string, unknown>]));
      copiedAt = run.completedAt;
    }

    const wanted = [...new Set(input.keywords.map(normalizeSeed).filter(Boolean))];
    const existing = new Set((await keywordsOf(tx, list.id)).map((k) => k.keyword));
    const fresh = wanted.filter((k) => !existing.has(k));
    if (existing.size + fresh.length > SEO_LISTS.maxKeywords) throw new CoreError("INVALID_INPUT", `A list can have at most ${SEO_LISTS.maxKeywords} keywords`);
    if (fresh.length > 0) {
      await tx.insert(seoSavedKeywords).values(
        fresh.map((keyword) => ({ orgId: actor.orgId, workspaceId: list.workspaceId, listId: list.id, keyword, metrics: copied.get(keyword) ?? null, metricsAt: copied.has(keyword) ? copiedAt : null })),
      );
      await tx.update(seoKeywordLists).set({ updatedAt: new Date() }).where(eq(seoKeywordLists.id, list.id));
    }
    await audit({ action: "seo.list.saved", entityType: "workspace", entityId: list.workspaceId, before: null, after: { listId: list.id, added: fresh.length, fromRunId: input.fromRunId ?? null } });
    return { listId: list.id, added: fresh.length, total: existing.size + fresh.length };
  },
});

export const seoListsRemove = defineAction({
  name: "seo.lists.remove",
  description:
    "Remove keywords from a keyword list, or delete the whole list when keywords is omitted. Stored refresh results are kept for the history. Free, but it deletes data and cannot be undone. Needs geogrid:manage (owner, admin, manager).",
  input: z.object({ listId: z.uuid(), keywords: z.array(keywordIn).min(1).max(SEO_LISTS.maxKeywords).optional() }),
  output: z.object({ removed: z.number(), listDeleted: z.boolean() }),
  permission: "geogrid:manage",
  kind: "write",
  async handler({ tx, actor, audit }, input) {
    const list = await loadList(tx, actor, input.listId, "geogrid:manage");
    if (!input.keywords) {
      const n = (await keywordsOf(tx, list.id)).length;
      await tx.delete(seoKeywordLists).where(eq(seoKeywordLists.id, list.id));
      await audit({ action: "seo.list.deleted", entityType: "workspace", entityId: list.workspaceId, before: { listId: list.id, name: list.name, keywords: n }, after: null });
      return { removed: n, listDeleted: true };
    }
    const gone = await tx
      .delete(seoSavedKeywords)
      .where(and(eq(seoSavedKeywords.listId, list.id), inArray(seoSavedKeywords.keyword, input.keywords.map(normalizeSeed))))
      .returning({ id: seoSavedKeywords.id });
    if (gone.length > 0) await tx.update(seoKeywordLists).set({ updatedAt: new Date() }).where(eq(seoKeywordLists.id, list.id));
    await audit({ action: "seo.list.keywords_removed", entityType: "workspace", entityId: list.workspaceId, before: { listId: list.id, count: gone.length }, after: null });
    return { removed: gone.length, listDeleted: false };
  },
});

export const seoListsRefresh = defineAction({
  name: "seo.lists.refresh",
  description:
    "Refresh the numbers of every keyword in a list: national volume, keyword difficulty, intent and CPC, and for a list with a city that city's monthly volume. Costs DataForSEO credit, charged to the organization's credit with its markup: maxChargeUsd is required and the call is refused when the current price is higher, so pass the refresh price from seo.lists.get. With the organization's own DataForSEO key OpenGMB charges nothing (maxChargeUsd 0 is enough). A refresh of the same keywords within 7 days returns the stored one at no cost. Results arrive asynchronously and are read with seo.lists.get. Needs geogrid:manage (owner, admin, manager).",
  input: z.object({ listId: z.uuid(), maxChargeUsd: z.number().min(0) }),
  output: z.object({ runId: z.string(), status: z.enum(["queued", "running", "done", "failed"]), cached: z.boolean(), chargedUsd: z.number() }),
  permission: "geogrid:manage",
  kind: "write",
  async preview(ctx, input) {
    const got = (await ctx.read("seo.lists.get", { listId: input.listId })) as { list: { name: string } | null; refresh: z.output<typeof priceOut> | null };
    const e = got.refresh;
    return { summary: `Refresh the numbers of keyword list "${got.list?.name ?? ""}": ${e ? priceLine(e, input.maxChargeUsd) : "nothing to refresh, or the price is not shown to your role"}`, diff: e };
  },
  async handler({ tx, db, actor, audit }, input) {
    const list = await loadList(tx, actor, input.listId, "geogrid:manage");
    const saved = await keywordsOf(tx, list.id);
    const keywords = saved.map((k) => k.keyword);
    const rowIds = saved.map((k) => k.id);
    if (keywords.length === 0) throw new CoreError("INVALID_INPUT", "Add keywords to the list first");
    const { byo, source } = await orgDfsMode(tx, actor.orgId);
    const now = new Date();
    const key = listCacheKey({ listId: list.id, rowIds });
    let cached = await findCached(tx, actor.orgId, key, now, source);
    if (!cached) {
      // Two identical requests at once: the second waits here, then finds the first one's run and reuses it.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('seo.list:' || ${key}))`);
      cached = await findCached(tx, actor.orgId, key, now, source);
    }
    if (cached) {
      await audit({ action: "seo.list_refresh.reopened", entityType: "workspace", entityId: list.workspaceId, before: null, after: { runId: cached.id, listId: list.id } });
      return { runId: cached.id, status: cached.status, cached: true, chargedUsd: 0 };
    }

    const { providerUsd, chargedUsd } = await priceOf(tx, actor.orgId, listEstimateUsd({ keywords: keywords.length, city: !!list.cityLocationName }), byo);
    if (chargedUsd > input.maxChargeUsd + 1e-9) {
      throw new CoreError("INVALID_INPUT", `The price is now $${chargedUsd.toFixed(2)}. Check the estimate and try again.`);
    }
    // An own-key run (byo is stored on the run) takes no budget, credit or platform cap and leaves no spend row.
    const spendId = await reserveSpend(tx, db, actor, { source, byo, chargedUsd, providerUsd, kind: "seo_list_metrics", now });
    const [run] = await tx
      .insert(seoRuns)
      .values({
        orgId: actor.orgId,
        workspaceId: list.workspaceId,
        locationId: list.locationId,
        listId: list.id,
        kind: "list_metrics",
        countryIso: list.countryIso,
        cityLocationName: list.cityLocationName,
        languageCode: list.languageCode,
        cacheKey: key,
        dataSource: source,
        byo,
        status: "queued",
        estimateChargeUsd: chargedUsd.toFixed(4),
        providerEstimateUsd: providerUsd.toFixed(6),
        spendId,
        result: { requested: keywords },
        createdBy: actor.userId,
      })
      .returning({ id: seoRuns.id });
    await enqueueJob(tx, SEO_RUNS_QUEUE, { runId: run!.id });
    await audit({
      action: "seo.list_refresh.requested",
      entityType: "workspace",
      entityId: list.workspaceId,
      before: null,
      after: { listId: list.id, keywords: keywords.length, estimateChargeUsd: chargedUsd },
    });
    return { runId: run!.id, status: "queued" as const, cached: false, chargedUsd: source === "live" && !byo ? chargedUsd : 0 };
  },
});
