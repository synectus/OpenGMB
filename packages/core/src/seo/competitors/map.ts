import { SEO_COMPETITORS } from "../../config/seo";
import { isSubdomainOf, normalizeSiteDomain } from "../sites/domain";

/** Parsers for the Labs competitor answers. They take `unknown` and never throw on a missing field. */

export type CompetitorSuggestion = { domain: string; sharedKeywords: number; avgPosition: number | null; etv: number | null; keywords: number | null };
export type GapCell = { state: "ranks"; position: number; url: string | null; etv: number | null } | { state: "not_top10" } | { state: "unknown" };
export type GapCompetitor = { domain: string; absent: { total: number; returned: number } | null; behind: { total: number; returned: number } | null; complete: boolean };
export type GapRow = { keyword: string; searchVolume: number | null; difficulty: number | null; intent: string | null; sitePosition: number | null; siteUrl: string | null; cells: GapCell[] };

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const strOrNull = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const items = (result: unknown): unknown[] => {
  const i = rec(result).items;
  return Array.isArray(i) ? i : [];
};

/** Suggested competitor websites: the site itself, its subdomains and anything that is not a website name is dropped; the most shared keywords first. */
export function mapSuggestions(result: unknown, siteDomain: string): CompetitorSuggestion[] {
  const out: CompetitorSuggestion[] = [];
  for (const it of items(result)) {
    const d = typeof rec(it).domain === "string" ? normalizeSiteDomain(rec(it).domain as string) : null;
    if (!d || !d.ok || d.domain === siteDomain || isSubdomainOf(d.domain, siteDomain)) continue;
    const full = rec(rec(rec(it).full_domain_metrics).organic);
    out.push({
      domain: d.domain,
      sharedKeywords: numOrNull(rec(it).intersections) ?? 0,
      avgPosition: numOrNull(rec(it).avg_position),
      etv: numOrNull(full.etv),
      keywords: numOrNull(full.count),
    });
  }
  // The provider is asked for this order; sorting here too means the answer does not depend on it being honoured.
  out.sort((a, b) => b.sharedKeywords - a.sharedKeywords || (a.avgPosition ?? Infinity) - (b.avgPosition ?? Infinity));
  const seen = new Set<string>();
  return out.filter((s) => !seen.has(s.domain) && !!seen.add(s.domain)).slice(0, SEO_COMPETITORS.suggestions);
}

export const gapKey = (keyword: string) => keyword.trim().toLowerCase();

type Answer = { absent: unknown; behind: unknown };

function callInfo(a: unknown): { total: number; returned: number } | null {
  if (a instanceof Error || a === undefined || a === null) return null;
  const returned = items(a).length;
  const total = numOrNull(rec(a).total_count);
  return { total: total === null ? returned : Math.max(total, returned), returned };
}

type Acc = { spellings: string[]; searchVolume: number | null; difficulty: number | null; intent: string | null; site: { position: number; url: string | null } | null; cells: (GapCell | undefined)[] };

/**
 * Merge the two calls of every competitor into one row per keyword. `competitors[i]` owns `answers[i]` and `cells[i]`.
 * Rows match on the trimmed lower-case keyword, never on array position. A competitor missing from a row is "not in the top 10"
 * only when both its calls answered in full; otherwise it is "unknown".
 */
export function mergeGap(competitors: string[], answers: Answer[]): { competitors: GapCompetitor[]; rows: GapRow[] } {
  const meta: GapCompetitor[] = competitors.map((domain, i) => {
    const absent = callInfo(answers[i]?.absent);
    const behind = callInfo(answers[i]?.behind);
    const full = (c: { total: number; returned: number } | null) => c !== null && c.total <= c.returned;
    return { domain, absent, behind, complete: full(absent) && full(behind) };
  });
  const acc = new Map<string, Acc>();
  // Keywords where any answer put the site in the top 10: they are not gaps, whichever call or competitor they came from.
  const siteInTop = new Set<string>();
  competitors.forEach((_, i) => {
    for (const [kind, answer] of [["absent", answers[i]?.absent], ["behind", answers[i]?.behind]] as const) {
      if (answer instanceof Error || answer === undefined || answer === null) continue;
      for (const it of items(answer)) {
        const kd = rec(rec(it).keyword_data);
        const keyword = strOrNull(kd.keyword)?.trim();
        if (!keyword) continue;
        const first = rec(rec(it).first_domain_serp_element);
        const position = numOrNull(first.rank_group);
        const key = gapKey(keyword);
        const second = rec(rec(it).second_domain_serp_element);
        const sp = numOrNull(second.rank_group);
        // Any answer showing the site in the top 10 settles it, even a row whose competitor position is unusable.
        if (sp !== null && sp > 0 && sp <= SEO_COMPETITORS.competitorTop) siteInTop.add(key);
        // The request filters on the top 10; a row without a usable top-10 position is not a gap row.
        if (position === null || position < 1 || position > SEO_COMPETITORS.competitorTop) continue;
        // The "behind" call only returns keywords where the site ranks, so it needs a position below the top 10 to count.
        if (kind === "behind" && (sp === null || sp <= SEO_COMPETITORS.competitorTop)) continue;
        let a = acc.get(key);
        if (!a) acc.set(key, (a = { spellings: [], searchVolume: null, difficulty: null, intent: null, site: null, cells: [] }));
        a.spellings.push(keyword);
        a.searchVolume ??= numOrNull(rec(kd.keyword_info).search_volume);
        a.difficulty ??= numOrNull(rec(kd.keyword_properties).keyword_difficulty);
        a.intent ??= strOrNull(rec(kd.search_intent_info).main_intent);
        const prev = a.cells[i];
        if (!prev || prev.state !== "ranks" || position < prev.position) a.cells[i] = { state: "ranks", position, url: strOrNull(first.url), etv: numOrNull(first.etv) };
        if (kind === "behind" && sp !== null && (!a.site || sp < a.site.position)) a.site = { position: sp, url: strOrNull(second.url) };
      }
    }
  });
  const best = (r: GapRow) => {
    const ranks = r.cells.filter((c): c is Extract<GapCell, { state: "ranks" }> => c.state === "ranks");
    return { etv: Math.max(...ranks.map((c) => c.etv ?? -Infinity)), pos: Math.min(...ranks.map((c) => c.position)) };
  };
  const rows: GapRow[] = [...acc.entries()].filter(([key]) => !siteInTop.has(key)).map(([key, a]) => ({
    // The lower-case spelling if one was seen, else the smallest, so the display never depends on the order the provider answered in.
    keyword: a.spellings.includes(key) ? key : [...a.spellings].sort()[0]!,
    searchVolume: a.searchVolume,
    difficulty: a.difficulty,
    intent: a.intent,
    sitePosition: a.site?.position ?? null,
    siteUrl: a.site?.url ?? null,
    cells: competitors.map((_, i): GapCell => a.cells[i] ?? (meta[i]!.complete ? { state: "not_top10" } : { state: "unknown" })),
  }));
  rows.sort((x, y) => {
    const bx = best(x);
    const by = best(y);
    return (by.etv === -Infinity ? 0 : 1) - (bx.etv === -Infinity ? 0 : 1) || (by.etv === bx.etv ? 0 : by.etv - bx.etv) || bx.pos - by.pos || (y.searchVolume ?? -1) - (x.searchVolume ?? -1) || x.keyword.localeCompare(y.keyword, "en");
  });
  return { competitors: meta, rows };
}
