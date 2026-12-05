import { and, eq, inArray, sql } from "drizzle-orm";
import { seoKeywordLists, seoSavedKeywords, type Db, type Tx } from "@opengmb/db";
import { normalizeSeed } from "../keywords/estimate";

export type KeywordVolume = { keyword: string; volume: number | null };

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * Search volumes for a tracker's keywords from numbers already stored in the workspace's keyword lists (no paid call).
 * One query. A city tracker reads `localVolume` from lists made for that city; a national tracker reads `searchVolume`
 * from any list of the country. No mixing: a city tracker never falls back to the national number. When several rows
 * match a keyword the newest `metrics_at` wins, then the smallest id. Matching is on normalizeSeed.
 */
export async function volumeSnapshot(
  db: Db | Tx,
  p: { orgId: string; workspaceId: string; countryIso: string; cityName: string | null; keywords: string[] },
): Promise<KeywordVolume[]> {
  const keys = p.keywords.map(normalizeSeed);
  const rows = keys.length === 0
    ? []
    : await db
        .select({ keyword: seoSavedKeywords.keyword, metrics: seoSavedKeywords.metrics, at: seoSavedKeywords.metricsAt, id: seoSavedKeywords.id })
        .from(seoSavedKeywords)
        .innerJoin(seoKeywordLists, eq(seoKeywordLists.id, seoSavedKeywords.listId))
        .where(
          and(
            eq(seoSavedKeywords.orgId, p.orgId),
            eq(seoSavedKeywords.workspaceId, p.workspaceId),
            eq(seoKeywordLists.countryIso, p.countryIso),
            p.cityName ? eq(seoKeywordLists.cityLocationName, p.cityName) : sql`true`,
            inArray(sql`regexp_replace(lower(btrim(${seoSavedKeywords.keyword})), '\\s+', ' ', 'g')`, keys),
          ),
        );
  const best = new Map<string, { v: number; at: number; id: string }>();
  for (const r of rows) {
    const m = (r.metrics ?? {}) as Record<string, unknown>;
    const v = num(p.cityName ? m.localVolume : m.searchVolume);
    if (v === null) continue;
    const key = normalizeSeed(r.keyword);
    const at = r.at ? r.at.getTime() : 0;
    const cur = best.get(key);
    if (!cur || at > cur.at || (at === cur.at && r.id < cur.id)) best.set(key, { v, at, id: r.id });
  }
  return keys.map((k, i) => ({ keyword: p.keywords[i]!, volume: best.get(k)?.v ?? null }));
}
