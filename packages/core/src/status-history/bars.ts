import { STATUS } from "../config/status";
import { toIncidents } from "./incidents";
import { googleSlotState, partSeverity } from "./severity";
import type { Bar, BarState, PartKey, PartSeverity, StatusRow } from "./types";

export { googleSlotState, partSeverity };

const NAME: Record<PartSeverity, BarState> = { 0: "operational", 1: "degraded", 2: "down" };

/**
 * The last `barDays` days as bars: 56 per part, one per 3 hours, or no_data when the part was never observed in that span.
 * - Web, worker, database: the worst state seen in the bar's slots.
 * - Google: the answer counts are summed over the whole bar and judged once (same minimums and ratios), so a
 *   short burst of failures inside many good calls does not colour a bar.
 * - A "not recorded" incident (nothing recorded, the service may have been down) that overlaps a bar makes it
 *   not_recorded for the affected parts, unless the bar already holds a degraded or down state. Google is not marked.
 * The last bar ends at the next 3-hour boundary after `now`.
 */
export function toBars(rows: StatusRow[], now: Date, parts: PartKey[]): Record<PartKey, Bar[]> {
  const count = (STATUS.barDays * 86_400_000) / STATUS.barMs;
  const end = (Math.floor(now.getTime() / STATUS.barMs) + 1) * STATUS.barMs;
  const first = end - count * STATUS.barMs;
  const worst = new Map<PartKey, (PartSeverity | null)[]>(parts.map((p) => [p, Array<PartSeverity | null>(count).fill(null)]));
  const sums = Array.from({ length: count }, () => ({ ok: 0, failed: 0 }));
  for (const r of rows) {
    const t = r.slotStart.getTime();
    if (t < first || t >= end) continue;
    const i = Math.floor((t - first) / STATUS.barMs);
    sums[i]!.ok += r.googleOk;
    sums[i]!.failed += r.googleFailed;
    for (const p of parts) {
      if (p === "google") continue;
      const s = partSeverity(r, p);
      const cur = worst.get(p)!;
      if (s !== null && (cur[i] === null || s > cur[i]!)) cur[i] = s;
    }
  }
  if (parts.includes("google")) worst.set("google", sums.map((c) => googleSlotState(c.ok, c.failed)));
  const gaps = toIncidents(rows, now, parts).filter((i) => i.state === "not_recorded");
  const out = {} as Record<PartKey, Bar[]>;
  for (const p of parts) {
    out[p] = worst.get(p)!.map((s, i) => {
      const start = first + i * STATUS.barMs;
      const stop = start + STATUS.barMs;
      let state: BarState = s === null ? "no_data" : NAME[s];
      if ((state === "no_data" || state === "operational") && p !== "google") {
        const hit = gaps.some(
          (g) =>
            (g.part === "all" || g.part === p) &&
            new Date(g.start).getTime() < stop &&
            (g.end ? new Date(g.end).getTime() : now.getTime()) > start,
        );
        if (hit) state = "not_recorded";
      }
      return { start: new Date(start).toISOString(), end: new Date(stop).toISOString(), state };
    });
  }
  return out;
}
