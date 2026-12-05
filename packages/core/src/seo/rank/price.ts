import { SEO_RANK } from "../../config/seo";
import { taskPriceUsd } from "../../config/geogrid";
import { estimateCostUsd, roundUpUsd } from "../../geogrid/cost";

export type RankSchedule = (typeof SEO_RANK.schedules)[number];

/** Whole cents, rounded up, ignoring float noise. */
const ceilCents = (n: number) => Math.ceil(Math.round(n * 1e6) / 1e4) / 100;

/**
 * Price of one check and the projected month. A check debits one run per keyword at `perRun`, so the price is
 * keywords x perRun (not the unrounded total). Own-key trackers are billed by the provider, not by us.
 */
export function rankPrice(p: { keywords: number; schedule: RankSchedule; markupPercent: number; byo: boolean }) {
  const markup = p.byo ? 0 : p.markupPercent;
  const perRun = p.byo ? 0 : estimateCostUsd({ driverId: "dataforseo_serp", points: 1, keywordCount: 1, markupPercent: markup });
  const checksPerMonth = SEO_RANK.checksPerMonth[p.schedule];
  const perCheckUsd = roundUpUsd(perRun * p.keywords);
  return {
    perCheckUsd,
    projectedMonthlyUsd: ceilCents(perCheckUsd * checksPerMonth),
    checksPerMonth,
    providerPerCheckUsd: p.byo ? 0 : roundUpUsd(taskPriceUsd("dataforseo_serp", "standard") * p.keywords),
  };
}
