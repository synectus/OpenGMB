// Pure display helpers for the competitor websites tab of /seo/sites (SEO6). No React; unit tested.
import type { Tr } from "./seo-keywords";

export const SITE_TABS = ["overview", "competitors"] as const;
export type SiteTab = (typeof SITE_TABS)[number];
/** An unknown or missing tab reads as the overview. */
export const siteTab = (v: string | undefined): SiteTab => ((SITE_TABS as readonly string[]).includes(v ?? "") ? (v as SiteTab) : "overview");

export type GapCellView = { state: "ranks"; position: number; url: string | null; etv: number | null } | { state: "not_top10" } | { state: "unknown" };
export type GapRowView = { keyword: string; searchVolume: number | null; difficulty: number | null; intent: string | null; sitePosition: number | null; siteUrl: string | null; cells: GapCellView[] };

/** Same competitor websites, whatever the order. */
export function sameSet(a: string[], b: string[]): boolean {
  const x = [...a].sort();
  const y = [...b].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

/** The free filters on the stored rows: no provider call. Both off returns the rows unchanged. */
export function filterGap<T extends GapRowView>(rows: T[], f: { siteNone: boolean; shared2: boolean }): T[] {
  return rows.filter((r) => (!f.siteNone || r.sitePosition === null) && (!f.shared2 || r.cells.filter((c) => c.state === "ranks").length >= 2));
}

export function cellText(cell: GapCellView, t: Tr): string {
  if (cell.state === "ranks") return t("sites.competitors.position", { position: cell.position });
  return cell.state === "not_top10" ? t("sites.competitors.notTop10") : t("sites.competitors.unknown");
}

export function siteText(row: Pick<GapRowView, "sitePosition">, t: Tr): string {
  return row.sitePosition === null ? t("sites.competitors.siteNone") : t("sites.competitors.sitePosition", { position: row.sitePosition });
}

export type GapState = { kind: "never" } | { kind: "running" } | { kind: "failed" } | { kind: "no_data" } | { kind: "partial"; missing: string[] };

/** What to tell about the keyword gap, in order: a check running or the newest one failed (next to the last result, never instead of it), then what the last result is. */
export function gapStates(latest: { note: string | null; missing: string[] } | null, o: { pending: boolean; failed: boolean }): GapState[] {
  const out: GapState[] = [];
  if (o.pending) out.push({ kind: "running" });
  else if (o.failed) out.push({ kind: "failed" });
  if (!latest) return out.length ? out : [{ kind: "never" }];
  if (latest.note === "no_data") out.push({ kind: "no_data" });
  else if (latest.note === "partial") out.push({ kind: "partial", missing: latest.missing });
  return out;
}

/** A plain sentence per state. Never a status code or an enum. Staff pass `tc` (the seoKeywordsCost translator) to add that nothing was charged; client roles never receive those strings. */
export function gapStateText(s: GapState, t: Tr, tc?: Tr | null): string {
  switch (s.kind) {
    case "never":
      return t("sites.competitors.state.never");
    case "running":
      return t("sites.competitors.state.running");
    case "failed":
      return tc ? tc("sites.gapFailed") : t("sites.competitors.state.failed");
    case "no_data":
      return t("sites.competitors.state.noData");
    case "partial":
      return t("sites.competitors.state.partial", { missing: s.missing.join(", ") });
  }
}
