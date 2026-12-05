import { SEO_SITES } from "../../config/seo";
import type { SeoRunTransport } from "../keywords/transport";
import { mapOverview, mapRankedKeywords, mapTopPages, type DomainOverview, type RankedKeyword, type TopPage } from "./map";

export type DomainSnapshotKind = "overview" | "ranked_keywords" | "top_pages";
export type DomainSnapshot =
  | { kind: "overview"; payload: { overview: DomainOverview | null }; providerCostUsd: number }
  | { kind: "ranked_keywords"; payload: { total: number; items: RankedKeyword[] }; providerCostUsd: number }
  | { kind: "top_pages"; payload: { total: number; items: TopPage[] }; providerCostUsd: number };

export type DomainCallsOutcome = {
  snapshots: DomainSnapshot[];
  /** Only the calls that answered: a failed call reports no cost. */
  providerTotal: number;
  /** Snapshot kinds whose call failed. */
  missing: DomainSnapshotKind[];
  /** All calls answered and DataForSEO knows nothing about the domain in this market. */
  noData: boolean;
  /** Set when every call failed: the name of the first error. */
  error: string | null;
  /** Every failure, so the caller can alert on an account refusal. */
  errors: unknown[];
};

/** The three Labs calls of one domain check, made at once. Never throws: a failure is reported in the outcome. */
export async function runDomainCalls(transport: SeoRunTransport, run: { targetDomain: string; locationCode: number; languageCode: string }): Promise<DomainCallsOutcome> {
  const base = { target: run.targetDomain, locationCode: run.locationCode, languageCode: run.languageCode };
  const [ov, rk, pg] = await Promise.allSettled([
    transport.labsDomain("overview", { ...base, limit: 1 }),
    transport.labsDomain("ranked_keywords", { ...base, limit: SEO_SITES.rankedKeywordsLimit, orderBy: ["ranked_serp_element.serp_item.etv,desc", "ranked_serp_element.serp_item.rank_group,asc", "keyword_data.keyword_info.search_volume,desc"] }),
    transport.labsDomain("relevant_pages", { ...base, limit: SEO_SITES.topPagesLimit, orderBy: ["metrics.organic.etv,desc"] }),
  ]);
  const snapshots: DomainSnapshot[] = [];
  const missing: DomainSnapshotKind[] = [];
  const errors: unknown[] = [];
  let providerTotal = 0;
  let overview: DomainOverview | null = null;
  let rankedCount = 0;
  if (ov.status === "fulfilled") {
    overview = mapOverview(ov.value.result);
    snapshots.push({ kind: "overview", payload: { overview }, providerCostUsd: ov.value.costUsd });
    providerTotal += ov.value.costUsd;
  } else {
    missing.push("overview");
    errors.push(ov.reason);
  }
  if (rk.status === "fulfilled") {
    const payload = mapRankedKeywords(rk.value.result);
    rankedCount = payload.items.length;
    snapshots.push({ kind: "ranked_keywords", payload, providerCostUsd: rk.value.costUsd });
    providerTotal += rk.value.costUsd;
  } else {
    missing.push("ranked_keywords");
    errors.push(rk.reason);
  }
  if (pg.status === "fulfilled") {
    snapshots.push({ kind: "top_pages", payload: mapTopPages(pg.value.result), providerCostUsd: pg.value.costUsd });
    providerTotal += pg.value.costUsd;
  } else {
    missing.push("top_pages");
    errors.push(pg.reason);
  }
  const all = missing.length === 3;
  return {
    snapshots,
    providerTotal,
    missing,
    noData: missing.length === 0 && overview === null && rankedCount === 0,
    error: all ? (errors[0] instanceof Error ? errors[0].name : "error") : null,
    errors,
  };
}
