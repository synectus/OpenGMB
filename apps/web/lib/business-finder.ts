// Pure helpers for the business finder on the Quick scan tab (SEO18). No React; unit tested.
import { usd as money, type Tr } from "./rank-tracking";

export type FinderQuote = { chargedUsd: number; providerUsd: number; cached: boolean; cachedAt: string | null; source: "fixture" | "sandbox" | "live"; byo: boolean; wouldExceed: boolean; balanceUsd: number | null };

/** A typed coordinate, or null when it is empty, not a number or outside the range. */
export function parseCoord(value: string, limit: 90 | 180): number | null {
  const v = value.trim();
  if (v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && Math.abs(n) <= limit ? n : null;
}

const usd = (n: number) => `$${n.toFixed(2)}`;

/** The one line shown before the paid button: what a click costs and why (stored result, own key, sample data). */
export function finderPriceLine(q: FinderQuote, t: Tr): string {
  if (q.cached) return t("finder.priceCached", { date: (q.cachedAt ?? "").slice(0, 10) });
  if (q.byo) return t("finder.priceByo");
  if (q.source !== "live") return t("finder.priceSample", { price: usd(q.chargedUsd) });
  return t("finder.priceLive", { price: usd(q.chargedUsd) });
}

/** A price the account cannot cover is a disabled button, not a failed click. */
export function canSearch(q: FinderQuote | null): boolean {
  if (!q) return false;
  if (q.wouldExceed) return false;
  if (q.byo || q.source !== "live" || q.cached) return true;
  return q.balanceUsd === null || q.balanceUsd + 1e-9 >= q.chargedUsd;
}

/** "4.6 (120)" or "-" for a business with no rating. */
export function ratingText(rating: number | null, reviews: number | null): string {
  if (rating === null) return "-";
  return reviews === null ? rating.toFixed(1) : `${rating.toFixed(1)} (${reviews})`;
}

/**
 * The Quick scan button of a result row. It is off until the scan's price is known and fits the budget (the same rule as the Quick scan
 * form), always carries the speed that price was read at, and names the price in its label so nobody pays unseen.
 */
export function scanButton(price: { estimateUsd: number; wouldExceed: boolean; speed: "standard" | "fast" } | null, tc: Tr): { enabled: boolean; speed: "standard" | "fast" | null; label: string } {
  if (!price) return { enabled: false, speed: null, label: tc("finder.scanLoading") };
  return { enabled: !price.wouldExceed, speed: price.speed, label: tc("finder.scanWithPrice", { price: money(price.estimateUsd) }) };
}
