import { STATUS } from "../config/status";
import { partSeverity } from "./severity";
import type { Incident, PartKey, StatusRow } from "./types";

const slotIndex = (d: Date) => Math.floor(d.getTime() / STATUS.slotMs);
const iso = (slot: number) => new Date(slot * STATUS.slotMs).toISOString();

/** Runs of consecutive slot numbers (in ascending input) for which `pred` holds. */
function runs(slots: number[]): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  for (const s of slots) {
    const last = out[out.length - 1];
    if (last && s === last.to + 1) last.to = s;
    else out.push({ from: s, to: s });
  }
  return out;
}

/**
 * ST1: the incident list, derived from the samples. No table, nobody types these in.
 * - A part is in an incident while it is at least degraded: at least `minBadSlots` bad slots, joined when
 *   at most `maxGapSlots` slots without an observation lie between them. Worst state wins.
 * - "not_recorded": `notRecordedSlots` or more consecutive finished slots with no web, worker or database
 *   observation at all (part "all"), or with the worker observed but web not (part "web"). Only after the
 *   first sample ever.
 * Newest first, last `incidentDays` days.
 */
export function toIncidents(rows: StatusRow[], now: Date, parts: PartKey[]): Incident[] {
  const cfg = STATUS.incident;
  const sorted = [...rows].sort((a, b) => a.slotStart.getTime() - b.slotStart.getTime());
  if (sorted.length === 0) return [];
  const cut = now.getTime() - STATUS.incidentDays * 86_400_000;
  const nowSlot = slotIndex(now);
  const firstSlot = slotIndex(sorted[0]!.slotStart);
  const out: Incident[] = [];
  const ongoing = (lastSlot: number) => lastSlot >= nowSlot - 1;

  for (const part of parts) {
    const byslot = new Map<number, number | null>();
    for (const r of sorted) byslot.set(slotIndex(r.slotStart), partSeverity(r, part));
    const bad = [...byslot].filter(([, v]) => v !== null && v >= 1).map(([s]) => s).sort((a, b) => a - b);
    let cur: { from: number; to: number; worst: number; n: number } | null = null;
    const flush = () => {
      if (cur && cur.n >= (part === "google" ? STATUS.google.minBadSlots : cfg.minBadSlots)) {
        out.push({
          part,
          upstream: part === "google",
          state: cur.worst >= 2 ? "down" : "degraded",
          start: iso(cur.from),
          end: ongoing(cur.to) ? null : iso(cur.to + 1),
        });
      }
      cur = null;
    };
    for (const s of bad) {
      const v = byslot.get(s)!;
      const joins =
        cur !== null &&
        s - cur.to - 1 <= cfg.maxGapSlots &&
        // between two bad slots only slots without an observation may lie
        Array.from({ length: s - cur.to - 1 }, (_, i) => byslot.get(cur!.to + 1 + i)).every((x) => x === undefined || x === null);
      if (joins) {
        cur!.to = s;
        cur!.worst = Math.max(cur!.worst, v);
        cur!.n++;
      } else {
        flush();
        cur = { from: s, to: s, worst: v, n: 1 };
      }
    }
    flush();
  }

  // Gaps: finished slots (the one in progress may simply not have been written yet).
  const lastDone = nowSlot - 1;
  const observed = (r: StatusRow) => r.web !== null || r.worker !== null || r.database !== null;
  const seen = new Set(sorted.filter(observed).map((r) => slotIndex(r.slotStart)));
  const missingAll: number[] = [];
  for (let s = firstSlot; s <= lastDone; s++) if (!seen.has(s)) missingAll.push(s);
  for (const run of runs(missingAll)) {
    if (run.to - run.from + 1 < cfg.notRecordedSlots) continue;
    const reachesNow = run.to === lastDone && !seen.has(nowSlot);
    out.push({ part: "all", upstream: false, state: "not_recorded", start: iso(run.from), end: reachesNow ? null : iso(run.to + 1) });
  }
  if (parts.includes("web")) {
    const noWeb = sorted
      .filter((r) => r.worker !== null && r.web === null && slotIndex(r.slotStart) <= lastDone)
      .map((r) => slotIndex(r.slotStart));
    for (const run of runs(noWeb)) {
      if (run.to - run.from + 1 < cfg.notRecordedSlots) continue;
      out.push({ part: "web", upstream: false, state: "not_recorded", start: iso(run.from), end: ongoing(run.to) ? null : iso(run.to + 1) });
    }
  }

  return out
    .filter((i) => (i.end ? new Date(i.end).getTime() : now.getTime()) >= cut)
    .sort((a, b) => b.start.localeCompare(a.start));
}
