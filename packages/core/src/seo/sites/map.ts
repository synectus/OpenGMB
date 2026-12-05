/** Parsers for the three DataForSEO Labs domain answers. They take `unknown` and never throw on a missing field. */

export type DomainOverview = {
  etv: number;
  keywords: number;
  bands: { top3: number; p4to10: number; p11to20: number; p21to100: number };
  newKeywords: number;
  lostKeywords: number;
};
export type RankedKeyword = {
  keyword: string;
  position: number;
  searchVolume: number | null;
  url: string | null;
  etv: number | null;
  difficulty: number | null;
  intent: string | null;
  isNew: boolean;
};
export type TopPage = { url: string; etv: number; keywords: number; top3: number };

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const strOrNull = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** The first overview item of the answer (`result[0]`), or null when DataForSEO has nothing for the domain. */
export function mapOverview(result: unknown): DomainOverview | null {
  const items = rec(result).items;
  const first = Array.isArray(items) ? items[0] : undefined;
  if (!first) return null;
  const o = rec(rec(rec(first).metrics).organic);
  if (Object.keys(o).length === 0) return null;
  const sum = (...keys: string[]) => keys.reduce((a, k) => a + num(o[k]), 0);
  return {
    etv: num(o.etv),
    keywords: num(o.count),
    bands: {
      top3: sum("pos_1", "pos_2_3"),
      p4to10: sum("pos_4_10"),
      p11to20: sum("pos_11_20"),
      p21to100: sum("pos_21_30", "pos_31_40", "pos_41_50", "pos_51_60", "pos_61_70", "pos_71_80", "pos_81_90", "pos_91_100"),
    },
    newKeywords: num(o.is_new),
    lostKeywords: num(o.is_lost),
  };
}

/** `result[0]` of ranked_keywords: DataForSEO's order is kept. */
export function mapRankedKeywords(result: unknown): { total: number; items: RankedKeyword[] } {
  const r = rec(result);
  const raw = Array.isArray(r.items) ? r.items : [];
  const items: RankedKeyword[] = [];
  for (const it of raw) {
    const kd = rec(rec(it).keyword_data);
    const keyword = strOrNull(kd.keyword);
    if (!keyword) continue;
    const serp = rec(rec(rec(it).ranked_serp_element).serp_item);
    items.push({
      keyword,
      position: num(serp.rank_group),
      searchVolume: numOrNull(rec(kd.keyword_info).search_volume),
      url: strOrNull(serp.url),
      etv: numOrNull(serp.etv),
      difficulty: numOrNull(rec(kd.keyword_properties).keyword_difficulty),
      intent: strOrNull(rec(kd.search_intent_info).main_intent),
      isNew: rec(serp.rank_changes).is_new === true,
    });
  }
  return { total: num(r.total_count) || items.length, items };
}

/** `result[0]` of relevant_pages, highest estimated traffic first (the order DataForSEO was asked for is not guaranteed). */
export function mapTopPages(result: unknown): { total: number; items: TopPage[] } {
  const r = rec(result);
  const raw = Array.isArray(r.items) ? r.items : [];
  const items: TopPage[] = [];
  for (const it of raw) {
    const url = strOrNull(rec(it).page_address);
    if (!url) continue;
    const o = rec(rec(rec(it).metrics).organic);
    items.push({ url, etv: num(o.etv), keywords: num(o.count), top3: num(o.pos_1) + num(o.pos_2_3) });
  }
  items.sort((a, b) => b.etv - a.etv);
  return { total: num(r.total_count) || items.length, items };
}
