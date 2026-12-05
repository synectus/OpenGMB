// Pure display helpers for the Rankings tab of a site (SEO7). No React; unit tested.
import type { Tr } from "./seo-keywords";
import { httpLink } from "./seo-sites";

export type Change = { dir: "up"; by: number } | { dir: "down"; by: number } | { dir: "same" } | { dir: "new" } | { dir: "lost" } | { dir: "none" };

/** Positions are 1..20, or null for "not in the top 20", or undefined for "no reading". Lower is better. */
export function rankChange(p: { latest: number | null | undefined; previous: number | null | undefined }): Change {
  const { latest, previous } = p;
  if (latest == null && previous == null) return { dir: "none" };
  if (previous == null) return { dir: "new" };
  if (latest == null) return { dir: "lost" };
  if (latest === previous) return { dir: "same" };
  return latest < previous ? { dir: "up", by: previous - latest } : { dir: "down", by: latest - previous };
}

export type RankCheck = { checkId: string; date: string; status: "running" | "done" | "failed" | "skipped"; skipReason: string | null; sovPercent: number | null; sovBasis: "volume" | "equal" | null; sovCounted: number | null; keywordCount: number; resultsMissing: number | null };
export type RankState = { key: "none" } | { key: "paused" } | { key: "running" } | { key: "skipped"; reason: string; date: string } | { key: "failed" } | { key: "no_data" } | { key: "ok" };

/** What to tell about a tracker, in order. `checks` are newest first. */
export function rankStates(p: { tracker: { active: boolean } | null; checks: RankCheck[]; pending: boolean }): RankState[] {
  if (!p.tracker) return [{ key: "none" }];
  const out: RankState[] = [];
  if (!p.tracker.active) out.push({ key: "paused" });
  if (p.pending) out.push({ key: "running" });
  const newest = p.checks[0];
  if (newest?.status === "skipped") out.push({ key: "skipped", reason: newest.skipReason ?? "budget_exceeded", date: newest.date.slice(0, 10) });
  if (newest?.status === "failed") out.push({ key: "failed" });
  if (p.checks.length === 0 && !p.pending) out.push({ key: "no_data" });
  if (p.checks.some((c) => c.status === "done")) out.push({ key: "ok" });
  return out;
}

/** One plain sentence for a state, from the `seoKeywords` translator. `tc` (the `seoKeywordsCost` translator) is staff only. */
export function rankStateText(s: RankState, t: Tr, o: { tc?: Tr | null; nextRunAt: string | null; price?: string }): string {
  switch (s.key) {
    case "none":
    case "ok":
      return "";
    case "paused":
      return o.tc ? o.tc("rank.paused") : t("sites.rank.state.paused");
    case "running":
      return t("sites.rank.state.running");
    case "skipped":
      return o.tc ? o.tc("rank.skipped", { date: s.date, reason: o.tc(`rank.skip.${s.reason}`) }) : t("sites.rank.state.skipped", { date: s.date });
    case "failed":
      return o.tc ? o.tc("rank.failed") : t("sites.rank.state.failed");
    case "no_data": {
      const time = o.nextRunAt ? o.nextRunAt.slice(0, 16).replace("T", " ") : "";
      if (!time) return t("sites.rank.state.noDataNoTime");
      return o.tc && o.price ? o.tc("rank.noData", { time, price: o.price }) : t("sites.rank.state.noData", { time });
    }
  }
}

/** The share-of-voice line: one point per finished check, oldest first. */
export function sovPoints(checks: RankCheck[]): { date: string; value: number }[] {
  // Newest first in, so the first check seen for a day is that day's latest: it alone draws the day's point.
  const seen = new Set<string>();
  const out: { date: string; value: number }[] = [];
  for (const c of checks) {
    if (c.status !== "done" || c.sovPercent === null || !Number.isFinite(c.sovPercent)) continue;
    const date = c.date.slice(0, 10);
    if (seen.has(date)) continue;
    seen.add(date);
    out.push({ date, value: c.sovPercent });
  }
  return out.reverse();
}

/** The note under the share of voice: how the volumes were used, and what could not be counted. "" without a finished check. */
export function sovNote(c: RankCheck | undefined, t: Tr): string {
  if (!c || c.status !== "done") return "";
  const parts: string[] = [];
  if (c.sovBasis === "equal") parts.push(t("sites.rank.sov.equal"));
  else if (c.sovBasis === "volume" && c.sovCounted !== null && c.sovCounted < c.keywordCount - (c.resultsMissing ?? 0)) {
    parts.push(t("sites.rank.sov.someNoVolume", { missing: c.keywordCount - (c.resultsMissing ?? 0) - c.sovCounted, total: c.keywordCount }));
  }
  if ((c.resultsMissing ?? 0) > 0) parts.push(t("sites.rank.sov.noResult", { count: c.resultsMissing ?? 0 }));
  return parts.join(" ");
}

export type Pricing = { perKeywordUsd: number; listPerKeywordUsd: number; checksPerMonth: { daily: number; weekly: number }; byo: boolean };
const ceil4 = (n: number) => Math.ceil(Math.round(n * 1e6) / 100) / 1e4;
const ceilCents = (n: number) => Math.ceil(Math.round(n * 1e6) / 1e4) / 100;

/** The price of one check and a month for the keyword count and cadence: the same arithmetic as the server (keywords x one search, rounded up). */
export function projectPrice(p: Pricing, keywords: number, schedule: "daily" | "weekly"): { perCheckUsd: number; monthlyUsd: number; listPerCheckUsd: number; listMonthlyUsd: number } {
  const per = ceil4(p.perKeywordUsd * keywords);
  const listPer = ceil4(p.listPerKeywordUsd * keywords);
  const n = p.checksPerMonth[schedule];
  return { perCheckUsd: per, monthlyUsd: ceilCents(per * n), listPerCheckUsd: listPer, listMonthlyUsd: ceilCents(listPer * n) };
}

/** Keywords typed one per line (or separated by commas): trimmed, empty lines dropped. The server normalises and de-duplicates. */
export const splitKeywords = (text: string): string[] => text.split(/[\n,]/).map((s) => s.trim()).filter(Boolean);

/** The Rankings tab's data as the page receives it (a structural copy of seo.sites.get's rank, so the client never imports core values). */
export type RankData = {
  tracker: { keywords: string[]; city: string | null; countryIso: string; schedule: "daily" | "weekly"; active: boolean; nextRunAt: string | null } | null;
  quote: { perCheckUsd: number; projectedMonthlyUsd: number; listPerCheckUsd: number; listMonthlyUsd: number; byo: boolean; source: "fixture" | "sandbox" | "live"; balanceUsd: number | null; remainingBudgetUsd: number; wouldExceed: boolean } | null;
  source: "fixture" | "sandbox" | "live";
  pricing: Pricing | null;
  maxKeywords: number;
  checks: RankCheck[];
  keywords: { keyword: string; latest: { date: string; position: number | null; url: string | null } | null; previous: { date: string; position: number | null; url: string | null } | null; change: number | null; history: { date: string; position: number | null }[] }[];
  pending: boolean;
  failed: { checkId: string; date: string } | null;
};

/** Sparkline values for a position history: higher is better, "not in the top 20" is the floor. */
export const sparkValues = (history: { position: number | null }[]): number[] => history.map((h) => 21 - (h.position ?? 21));

/** Checks a month as a short number for the price line: 30, or 4.3 for weekly. */
export const checksLabel = (n: number): string => String(Math.round(n * 10) / 10);

/** The ranking page of one reading: a link, "unknown" (a position whose page Google does not show, such as a redirect-wrapped result), or nothing. */
export function rankPage(r: { position: number | null; url: string | null } | null): { kind: "link"; url: string } | { kind: "unknown" } | { kind: "none" } {
  if (!r || r.position === null) return { kind: "none" };
  return httpLink(r.url) ? { kind: "link", url: r.url! } : { kind: "unknown" };
}
