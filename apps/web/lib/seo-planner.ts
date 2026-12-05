// Pure display helpers for /seo/planner. No React; unit tested.
import { enT, type Tr } from "./seo-keywords";

export function plannerHref(p: { ws?: string; location?: string; country?: string } = {}): string {
  const q = new URLSearchParams();
  if (p.ws) q.set("ws", p.ws);
  if (p.location) q.set("location", p.location);
  if (p.country) q.set("country", p.country);
  const s = q.toString();
  return s ? `/seo/planner?${s}` : "/seo/planner";
}

export type MatrixCell = { service: string; city: string; keyword: string; sent: boolean; volume: number | null };
export type MatrixRow = { service: string; cells: { cell: MatrixCell | null; notChecked: boolean }[]; total: number | null };

/** Sum of the known volumes, each distinct keyword once (two cells that share a keyword share one number); null when there is none ("No data", never 0). */
const sumKnown = (xs: ({ keyword: string; volume: number | null } | null)[]): number | null => {
  const seen = new Map<string, number>();
  for (const x of xs) if (x && x.volume !== null) seen.set(x.keyword, x.volume);
  return seen.size === 0 ? null : [...seen.values()].reduce((a, b) => a + b, 0);
};

/** One row per service in order, one value per city in order, a row total and a total per city. An unsent or missing cell is flagged notChecked. */
export function matrixRows(services: string[], cities: string[], cells: MatrixCell[]): { rows: MatrixRow[]; columnTotals: (number | null)[]; grandTotal: number | null } {
  const by = new Map(cells.map((c) => [`${c.service}\u0000${c.city}`, c]));
  const counted = (r: { cell: MatrixCell | null; notChecked: boolean }) => (r.notChecked ? null : r.cell);
  const rows = services.map((service) => {
    const row = cities.map((city) => {
      const cell = by.get(`${service}\u0000${city}`) ?? null;
      return { cell, notChecked: !cell || !cell.sent };
    });
    return { service, cells: row, total: sumKnown(row.map(counted)) };
  });
  const columnTotals = cities.map((_, i) => sumKnown(rows.map((r) => counted(r.cells[i]!))));
  return { rows, columnTotals, grandTotal: sumKnown(rows.flatMap((r) => r.cells.map(counted))) };
}

/** A grouped number, "No data" for a sent cell Google has no number for, "Not checked" for a phrase that was not sent. */
export function cellText(cell: { sent: boolean; volume: number | null } | null, t: Tr = enT): string {
  if (!cell || !cell.sent) return t("planner.notChecked");
  return cell.volume === null ? t("labels.noData") : cell.volume.toLocaleString("en-US");
}

export function totalText(n: number | null, t: Tr = enT): string {
  return n === null ? t("labels.noData") : n.toLocaleString("en-US");
}

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
const keySet = (xs: string[], f: (s: string) => string) => [...new Set(xs.map(f))].sort().join("\u0000");

/** True when two selections would be the same paid request: same services (any order or case) and same cities (any order). */
export function sameSelection(a: { services: string[]; cities: string[] }, b: { services: string[]; cities: string[] }): boolean {
  return keySet(a.services, norm) === keySet(b.services, norm) && keySet(a.cities, (c) => c.trim().toLowerCase()) === keySet(b.cities, (c) => c.trim().toLowerCase());
}

export type PlannerState = { kind: "never" } | { kind: "running" } | { kind: "done" } | { kind: "no_data" } | { kind: "failed" };

/** What to tell, in order: a run working now or the newest one failed (shown next to the last result, never instead of it), then what the last result is. */
export function plannerState(latest: { note: string | null } | null, o: { pending: boolean; failed: boolean }): PlannerState[] {
  const out: PlannerState[] = [];
  if (o.pending) out.push({ kind: "running" });
  else if (o.failed) out.push({ kind: "failed" });
  if (!latest) return out.length ? out : [{ kind: "never" }];
  if (latest.note === "no_data") out.push({ kind: "no_data" });
  return out.length ? out : [{ kind: "done" }];
}

/** The price to tell staff about a finished run: only what the platform charged (not own-key, fixture or a role without money). */
export function plannerChargedPrice(latest: { byo: boolean; chargedUsd: number | null } | null, format: (n: number) => string): string | undefined {
  return latest && !latest.byo && (latest.chargedUsd ?? 0) > 0 ? format(latest.chargedUsd!) : undefined;
}

/**
 * One plain sentence for a state, from the `seoKeywords` translator `t`. Staff pass `tc` (the `seoKeywordsCost` translator)
 * to add what a no-data run cost; the cost is never mentioned when nothing was charged.
 */
export function plannerStateText(s: PlannerState, t: Tr, o: { country: string; tc?: Tr | null; /** What the run cost, already formatted; staff only. */ price?: string }): string {
  switch (s.kind) {
    case "never":
      return t("planner.state.never");
    case "running":
      return t("planner.state.running");
    case "done":
      return "";
    case "no_data":
      return o.tc && o.price ? o.tc("planner.noData", { country: o.country, price: o.price }) : t("planner.state.noData", { country: o.country });
    case "failed":
      return o.tc ? o.tc("planner.failed") : t("planner.state.failed");
  }
}
