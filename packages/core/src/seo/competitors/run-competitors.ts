import { SEO_COMPETITORS } from "../../config/seo";
import type { SeoRunTransport } from "../keywords/transport";
import { mapSuggestions, mergeGap, type CompetitorSuggestion, type GapCompetitor, type GapRow } from "./map";

export type CompetitorSnapshot =
  | { kind: "competitor_suggestions"; payload: { total: number; items: CompetitorSuggestion[] }; providerCostUsd: number }
  | { kind: "keyword_gap"; payload: { competitors: GapCompetitor[]; rows: GapRow[] }; providerCostUsd: number };

export type CompetitorCallsOutcome = {
  snapshots: CompetitorSnapshot[];
  /** Only the calls that answered: a failed call reports no cost. */
  providerTotal: number;
  /** Competitor domains with a failed call (gap only). */
  missing: string[];
  /** Every call answered and there is nothing to show. */
  noData: boolean;
  /** Set when every call failed: the name of the first error. */
  error: string | null;
  errors: unknown[];
};

type Place = { locationCode: number; languageCode: string };
const errName = (e: unknown) => (e instanceof Error ? e.name : "error");

/** The one competitors_domain call. Never throws. `limit` leaves room for the site itself, which the provider returns as an item. */
export async function runSuggestCall(transport: SeoRunTransport, run: Place & { targetDomain: string }): Promise<CompetitorCallsOutcome> {
  try {
    const r = await transport.labsCompetitors({
      target: run.targetDomain,
      locationCode: run.locationCode,
      languageCode: run.languageCode,
      limit: SEO_COMPETITORS.suggestions + 1,
      orderBy: ["intersections,desc", "avg_position,asc"],
    });
    const items = mapSuggestions(r.result, run.targetDomain);
    const total = (r.result as { total_count?: unknown } | null)?.total_count;
    return {
      snapshots: [{ kind: "competitor_suggestions", payload: { total: typeof total === "number" && Number.isFinite(total) ? total : items.length, items }, providerCostUsd: r.costUsd }],
      providerTotal: r.costUsd,
      missing: [],
      noData: items.length === 0,
      error: null,
      errors: [],
    };
  } catch (e) {
    return { snapshots: [], providerTotal: 0, missing: [], noData: false, error: errName(e), errors: [e] };
  }
}

const TOP = ["first_domain_serp_element.rank_group", "<=", SEO_COMPETITORS.competitorTop];
const ORDER = ["first_domain_serp_element.etv,desc", "first_domain_serp_element.rank_group,asc", "keyword_data.keyword_info.search_volume,desc"];

/**
 * Two domain_intersection calls per competitor, all at once. A: the competitor is in the top 10 and the site is not in the
 * provider's top 100. B: the competitor is in the top 10 and the site is behind it (11 to 100), which gives the site's own position.
 * Never throws: a failed call makes that competitor `missing`; the run fails only when every call failed.
 */
export async function runGapCalls(transport: SeoRunTransport, run: Place & { targetDomain: string }, competitors: string[]): Promise<CompetitorCallsOutcome> {
  const base = { target2: run.targetDomain, locationCode: run.locationCode, languageCode: run.languageCode, limit: SEO_COMPETITORS.gapRowsPerCall, orderBy: ORDER };
  const calls = competitors.flatMap((c) => [
    transport.labsIntersection({ ...base, target1: c, intersections: false, filters: [TOP] }),
    transport.labsIntersection({ ...base, target1: c, intersections: true, filters: [TOP, "and", ["second_domain_serp_element.rank_group", ">", SEO_COMPETITORS.competitorTop]] }),
  ]);
  const settled = await Promise.allSettled(calls);
  const errors: unknown[] = [];
  const missing: string[] = [];
  let providerTotal = 0;
  let failedCalls = 0;
  const answers = competitors.map((c, i) => {
    const pick = (s: PromiseSettledResult<{ result: unknown; costUsd: number }>): unknown => {
      if (s.status === "fulfilled") {
        providerTotal += s.value.costUsd;
        return s.value.result ?? { items: [] };
      }
      errors.push(s.reason);
      failedCalls++;
      return s.reason instanceof Error ? s.reason : new Error("error");
    };
    const absent = pick(settled[2 * i]!);
    const behind = pick(settled[2 * i + 1]!);
    if (absent instanceof Error || behind instanceof Error) missing.push(c);
    return { absent, behind };
  });
  if (failedCalls === calls.length) return { snapshots: [], providerTotal: 0, missing, noData: false, error: errName(errors[0]), errors };
  const merged = mergeGap(competitors, answers);
  return {
    snapshots: [{ kind: "keyword_gap", payload: merged, providerCostUsd: providerTotal }],
    providerTotal,
    missing,
    noData: failedCalls === 0 && merged.rows.length === 0,
    error: null,
    errors,
  };
}
