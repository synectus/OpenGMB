import { estimateCostUsd, type GridSpeed } from "@opengmb/core";

/** What one scheduled keyword check charges: one SERP task at the organization's default speed and markup, rounded up as a scheduled run is. */
export function trackCheckPriceUsd(p: { markupPercent: number; speed: GridSpeed }): number {
  return estimateCostUsd({ driverId: "dataforseo_serp", points: 1, keywordCount: 1, markupPercent: p.markupPercent, speed: p.speed });
}
