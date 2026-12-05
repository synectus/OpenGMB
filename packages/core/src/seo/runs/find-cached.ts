import { and, desc, eq, gte, inArray } from "drizzle-orm";
import { seoRuns, type Db, type Tx } from "@opengmb/db";
import { SEO_RUNS, SEO_SITES } from "../../config/seo";
import type { RankSource } from "../../geogrid/drivers/source";

/**
 * A stored result that makes a repeat free: a `done` run that is complete (note null, or no_data: DataForSEO has nothing and
 * Labs data is weekly) inside the cache window, a partial run inside the shorter partial window, or an in-flight run
 * (queued or running, not yet stale). Matched by cache key, so it is shared by the same workspace, domain, country and language only.
 */
export async function findCached(tx: Tx | Db, orgId: string, key: string, now: Date, source: RankSource, kind: "domain" | "competitor_suggest" | "keyword_gap" = "domain") {
  const since = new Date(now.getTime() - SEO_SITES.cacheDays * 86_400_000);
  const inFlightSince = new Date(now.getTime() - SEO_RUNS.sweepQueuedAfterMs);
  const candidates = await tx
    .select({ id: seoRuns.id, status: seoRuns.status, createdAt: seoRuns.createdAt, note: seoRuns.note })
    .from(seoRuns)
    .where(and(eq(seoRuns.orgId, orgId), eq(seoRuns.kind, kind), eq(seoRuns.cacheKey, key), inArray(seoRuns.status, ["done", "queued", "running"]), eq(seoRuns.dataSource, source), gte(seoRuns.createdAt, since)))
    .orderBy(desc(seoRuns.createdAt))
    .limit(10);
  const partialSince = new Date(now.getTime() - SEO_SITES.partialCacheHours * 3_600_000);
  return candidates.find((c) => (c.status === "done" ? c.note === null || c.note === "no_data" || (c.note === "partial" && c.createdAt >= partialSince) : c.createdAt >= inFlightSince)) ?? null;
}
