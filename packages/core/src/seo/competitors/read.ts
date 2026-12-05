import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { seoDomainSnapshots, seoRuns, seoSiteCompetitors, type Tx } from "@opengmb/db";
import type { Actor } from "../../actor";
import { SEO_PRICES } from "../../config/seo";
import { orgDfsMode } from "../../geogrid/drivers/source";
import { roleHasPermission } from "../../permissions";
import { findCached } from "../runs/find-cached";
import { gapCacheKey, gapEstimateUsd, suggestCacheKey, suggestEstimateUsd } from "../runs/estimate";
import { priceInfo, priceOf, priceOut } from "../runs/shared";
import type { seoSites } from "@opengmb/db";

type SiteRow = typeof seoSites.$inferSelect;
type RunRow = typeof seoRuns.$inferSelect;

const status = z.enum(["queued", "running", "done", "failed"]);
const suggestionOut = z.object({ domain: z.string(), sharedKeywords: z.number(), avgPosition: z.number().nullable(), etv: z.number().nullable(), keywords: z.number().nullable(), added: z.boolean() });
const cellOut = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ranks"), position: z.number(), url: z.string().nullable(), etv: z.number().nullable() }),
  z.object({ state: z.literal("not_top10") }),
  z.object({ state: z.literal("unknown") }),
]);
const callOut = z.object({ total: z.number(), returned: z.number() }).nullable();
const gapCompetitorOut = z.object({ domain: z.string(), absent: callOut, behind: callOut, complete: z.boolean() });
const gapRowOut = z.object({ keyword: z.string(), searchVolume: z.number().nullable(), difficulty: z.number().nullable(), intent: z.string().nullable(), sitePosition: z.number().nullable(), siteUrl: z.string().nullable(), cells: z.array(cellOut) });
const pendingOut = z.object({ runId: z.string(), status: z.enum(["queued", "running"]), startedAt: z.string().nullable() });
const failedOut = z.object({ runId: z.string(), createdAt: z.string(), error: z.string().nullable() });
const runHead = { runId: z.string(), completedAt: z.string().nullable(), chargedUsd: z.number().nullable(), byo: z.boolean(), cached: z.boolean() };

export const competitorsOut = z.object({
  list: z.array(z.object({ domain: z.string(), source: z.enum(["suggested", "typed"]), createdAt: z.string() })),
  suggestions: z.object({
    latest: z.object({ ...runHead, note: z.string().nullable(), total: z.number(), items: z.array(suggestionOut) }).nullable(),
    pending: pendingOut.nullable(),
    failed: failedOut.nullable(),
    quote: priceOut.nullable(),
  }),
  gap: z.object({
    latest: z.object({ ...runHead, status, note: z.string().nullable(), competitors: z.array(gapCompetitorOut), missing: z.array(z.string()), rows: z.array(gapRowOut) }).nullable(),
    pending: pendingOut.nullable(),
    failed: failedOut.nullable(),
    quote: priceOut.nullable(),
    setChanged: z.boolean(),
  }),
});
export type CompetitorsView = z.output<typeof competitorsOut>;

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});

/** A stored payload is read defensively: one bad item is dropped, never the whole result (a bad row must not break every later read). */
function cleanCell(v: unknown): z.output<typeof cellOut> {
  const c = rec(v);
  if (c.state === "ranks" && num(c.position) !== null) return { state: "ranks", position: num(c.position)!, url: str(c.url), etv: num(c.etv) };
  return c.state === "not_top10" ? { state: "not_top10" } : { state: "unknown" };
}
function cleanCall(v: unknown): { total: number; returned: number } | null {
  const c = rec(v);
  return num(c.total) !== null && num(c.returned) !== null ? { total: num(c.total)!, returned: num(c.returned)! } : null;
}
export function cleanGap(payload: unknown, width: number) {
  const p = rec(payload);
  const competitors = (Array.isArray(p.competitors) ? p.competitors : []).flatMap((c) => {
    const o = rec(c);
    return str(o.domain) ? [{ domain: str(o.domain)!, absent: cleanCall(o.absent), behind: cleanCall(o.behind), complete: o.complete === true }] : [];
  });
  const rows = (Array.isArray(p.rows) ? p.rows : []).flatMap((r) => {
    const o = rec(r);
    if (!str(o.keyword)) return [];
    const cells = Array.isArray(o.cells) ? o.cells.map(cleanCell) : [];
    // A row must have one cell per competitor of its run; a short one is padded with unknown, never shifted.
    while (cells.length < width) cells.push({ state: "unknown" });
    return [{ keyword: str(o.keyword)!, searchVolume: num(o.searchVolume), difficulty: num(o.difficulty), intent: str(o.intent), sitePosition: num(o.sitePosition), siteUrl: str(o.siteUrl), cells: cells.slice(0, width) }];
  });
  return { competitors, rows };
}
function cleanSuggestions(payload: unknown, listed: Set<string>) {
  const p = rec(payload);
  const items = (Array.isArray(p.items) ? p.items : []).flatMap((i) => {
    const o = rec(i);
    return str(o.domain) ? [{ domain: str(o.domain)!, sharedKeywords: num(o.sharedKeywords) ?? 0, avgPosition: num(o.avgPosition), etv: num(o.etv), keywords: num(o.keywords), added: listed.has(str(o.domain)!) }] : [];
  });
  return { total: num(p.total) ?? items.length, items };
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

/**
 * The competitor websites of a site, their suggestions and the keyword gap, in a fixed number of queries however many competitors
 * there are. Money fields are null without geogrid:cost.
 */
export async function readCompetitors(tx: Tx, actor: Actor, site: SiteRow): Promise<CompetitorsView> {
  const showMoney = roleHasPermission(actor.role, "geogrid:cost");
  const { source, byo } = await orgDfsMode(tx, actor.orgId);
  const now = new Date();
  const listRows = await tx
    .select({ domain: seoSiteCompetitors.domain, source: seoSiteCompetitors.source, createdAt: seoSiteCompetitors.createdAt })
    .from(seoSiteCompetitors)
    .where(and(eq(seoSiteCompetitors.siteId, site.id), eq(seoSiteCompetitors.orgId, actor.orgId)))
    .orderBy(seoSiteCompetitors.domain);
  const current = listRows.map((r) => r.domain);
  const listed = new Set(current);
  const sKey = suggestCacheKey(site);
  const gKey = gapCacheKey({ ...site, competitors: current });

  const common = (kind: "competitor_suggest" | "keyword_gap") => and(eq(seoRuns.orgId, actor.orgId), eq(seoRuns.kind, kind), eq(seoRuns.workspaceId, site.workspaceId), eq(seoRuns.targetDomain, site.domain), eq(seoRuns.countryIso, site.countryIso), eq(seoRuns.languageCode, site.languageCode), eq(seoRuns.dataSource, source));
  const newest = async (kind: "competitor_suggest" | "keyword_gap", extra?: ReturnType<typeof eq>, doneOnly = false) =>
    (await tx.select().from(seoRuns).where(and(common(kind), extra, doneOnly ? eq(seoRuns.status, "done") : undefined)).orderBy(desc(seoRuns.createdAt)).limit(1))[0] ?? null;

  const [sTop, sDone, gTop] = [await newest("competitor_suggest"), await newest("competitor_suggest", eq(seoRuns.cacheKey, sKey), true), await newest("keyword_gap")];
  const sHit = await findCached(tx, actor.orgId, sKey, now, source, "competitor_suggest");
  const gHit = current.length ? await findCached(tx, actor.orgId, gKey, now, source, "keyword_gap") : null;
  // The result shown: the stored one the quote calls free if there is one, else the newest finished check of this site, whatever set it was run against.
  const gDone = gHit?.status === "done" ? ((await tx.select().from(seoRuns).where(and(eq(seoRuns.id, gHit.id), eq(seoRuns.orgId, actor.orgId)))).at(0) ?? null) : await newest("keyword_gap", undefined, true);

  const ids = [sDone?.id, gDone?.id].filter((x): x is string => !!x);
  const snaps = ids.length ? await tx.select().from(seoDomainSnapshots).where(and(inArray(seoDomainSnapshots.runId, ids), eq(seoDomainSnapshots.orgId, actor.orgId))) : [];
  const payloadOf = (runId: string, kind: string) => snaps.find((x) => x.runId === runId && x.kind === kind)?.payload;
  const charged = (r: RunRow) => (showMoney ? Number(r.chargedUsd ?? 0) : null);
  const pending = (r: RunRow | null) => (r && (r.status === "queued" || r.status === "running") ? { runId: r.id, status: r.status, startedAt: iso(r.startedAt) } : null);
  const failed = (r: RunRow | null) => (r?.status === "failed" ? { runId: r.id, createdAt: r.createdAt.toISOString(), error: r.error } : null);

  const sQuote = showMoney ? await priceInfo(tx, actor, { ...(await priceOf(tx, actor.orgId, suggestEstimateUsd(), byo)), cached: sHit, source, byo, sourceUrls: [SEO_PRICES.labs.sourceUrl], verifiedOn: SEO_PRICES.labs.verifiedOn, now }) : null;
  const gQuote = showMoney && current.length ? await priceInfo(tx, actor, { ...(await priceOf(tx, actor.orgId, gapEstimateUsd(current.length), byo)), cached: gHit, source, byo, sourceUrls: [SEO_PRICES.labs.sourceUrl], verifiedOn: SEO_PRICES.labs.verifiedOn, now }) : null;

  let gapLatest: CompetitorsView["gap"]["latest"] = null;
  let setChanged = false;
  if (gDone) {
    const asked = ((rec(gDone.result).competitors as unknown[]) ?? []).filter((c): c is string => typeof c === "string");
    const cleaned = cleanGap(payloadOf(gDone.id, "keyword_gap"), asked.length);
    setChanged = !sameSet(asked, current);
    gapLatest = {
      runId: gDone.id,
      status: "done",
      note: gDone.note,
      completedAt: iso(gDone.completedAt),
      chargedUsd: charged(gDone),
      byo: gDone.byo,
      cached: gHit?.id === gDone.id,
      competitors: cleaned.competitors,
      missing: ((rec(gDone.result).missing as unknown[]) ?? []).filter((c): c is string => typeof c === "string"),
      rows: cleaned.rows,
    };
  }
  const sug = sDone ? cleanSuggestions(payloadOf(sDone.id, "competitor_suggestions"), listed) : null;
  return {
    list: listRows.map((r) => ({ domain: r.domain, source: r.source, createdAt: r.createdAt.toISOString() })),
    suggestions: {
      latest: sDone && sug ? { runId: sDone.id, completedAt: iso(sDone.completedAt), chargedUsd: charged(sDone), byo: sDone.byo, cached: sHit?.id === sDone.id, note: sDone.note, total: sug.total, items: sug.items } : null,
      pending: pending(sTop),
      failed: failed(sTop),
      quote: sQuote,
    },
    gap: { latest: gapLatest, pending: pending(gTop), failed: failed(gTop), quote: gQuote, setChanged },
  };
}
