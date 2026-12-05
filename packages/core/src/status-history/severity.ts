import { STATUS } from "../config/status";
import type { PartKey, PartSeverity, StatusRow } from "./types";

/**
 * Google's state from answer counts (one slot, a whole bar, or the last 30 minutes summed): null (no verdict)
 * with fewer than `minTotal` counted calls; otherwise operational unless at least `minFailed` failed AND the
 * failed share reaches the degraded or down ratio.
 */
export function googleSlotState(ok: number, failed: number): PartSeverity | null {
  const g = STATUS.google;
  const total = ok + failed;
  if (total < g.minTotal) return null;
  if (failed < g.minFailed) return 0;
  const ratio = failed / total;
  if (ratio >= g.downRatio) return 2;
  if (ratio >= g.degradedRatio) return 1;
  return 0;
}

/** The state of one part in one slot, or null when nothing was observed (or, for Google, no verdict). */
export function partSeverity(r: StatusRow, part: PartKey): PartSeverity | null {
  if (part === "google") return googleSlotState(r.googleOk, r.googleFailed);
  const v = r[part];
  return v === 0 || v === 1 || v === 2 ? v : null;
}
