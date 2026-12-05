// Pure display helpers for /seo/lists and /seo/serp. No React; unit tested.
import type { PriceEstimate, Tr } from "./seo-keywords";

export function serpHref(p: { keyword?: string; countryIso?: string; ws?: string; location?: string; run?: string }): string {
  const q = new URLSearchParams();
  if (p.keyword) q.set("keyword", p.keyword);
  if (p.countryIso) q.set("country", p.countryIso);
  if (p.ws) q.set("ws", p.ws);
  if (p.location) q.set("location", p.location);
  if (p.run) q.set("run", p.run);
  const s = q.toString();
  return s ? `/seo/serp?${s}` : "/seo/serp";
}

export function listsHref(p: { ws?: string; list?: string } = {}): string {
  const q = new URLSearchParams();
  if (p.ws) q.set("ws", p.ws);
  if (p.list) q.set("list", p.list);
  const s = q.toString();
  return s ? `/seo/lists?${s}` : "/seo/lists";
}

/** Where the client is on a Google results page, from the `seoKeywords` translator `t`. */
export function ownPositionText(own: { localPackRank: number | null; organicRank: number | null }, t: Tr): string {
  const pack = own.localPackRank === null ? t("serp.notInPack") : t("serp.inPack", { rank: own.localPackRank });
  const organic = own.organicRank === null ? t("serp.notInTop10") : t("serp.inTop10", { rank: own.organicRank });
  return `${pack}; ${organic}`;
}

/** False when the wallet is below the price. A null balance means billing is off: always affordable. */
export function canAfford(p: { balanceUsd: number | null; chargedUsd: number }): boolean {
  return p.balanceUsd === null || p.balanceUsd + 1e-9 >= p.chargedUsd;
}

const usd = (n: number) => `$${n.toFixed(2)}`;

/** The one plain line next to a paid button (list refresh, Google results), from the `seoKeywordsCost` translator `tc`. */
export function actionPriceLine(e: PriceEstimate, tc: Tr, cachedKey = "action.cached"): string {
  if (e.cached && e.inFlight) return tc("action.running");
  if (e.cached) return tc(cachedKey, { date: (e.cachedAt ?? "").slice(0, 10) });
  if (e.byo) return tc("action.byo", { price: usd(Math.ceil(Math.round((e.providerUsd ?? 0) * 1e4) / 100) / 100) });
  if (e.source !== "live") return tc("action.sample", { price: usd(e.chargedUsd) });
  if (e.balanceUsd !== null && !canAfford(e)) return tc("action.low", { price: usd(e.chargedUsd), balance: usd(e.balanceUsd) });
  return e.balanceUsd === null ? tc("action.lineNoBalance", { price: usd(e.chargedUsd) }) : tc("action.line", { price: usd(e.chargedUsd), balance: usd(e.balanceUsd) });
}
