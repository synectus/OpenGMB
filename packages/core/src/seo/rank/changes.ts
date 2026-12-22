import { z } from "zod";

type Reading = { date: string; position: number | null };
export type RankChangeInput = { keyword: string; history: Reading[] };

const item = z.object({
  keyword: z.string(),
  /** Organic position at the start of the window; null = not in the top results. */
  fromPosition: z.number().nullable(),
  /** Organic position now (the newest reading); null = not in the top results. */
  toPosition: z.number().nullable(),
  fromDate: z.string(),
  toDate: z.string(),
  /** Places gained (positive = better); null when one side is not in the top results. */
  change: z.number().nullable(),
});
/** Counts come first: a tool result cut at the assistant's length limit loses the end, never the totals. */
export const rankChangesOut = z.object({
  site: z.object({ id: z.string(), domain: z.string() }),
  days: z.number(),
  /** False when the site has no rank tracker: nothing to compare. */
  tracked: z.boolean(),
  droppedCount: z.number(),
  improvedCount: z.number(),
  /** Same position at both readings (ranking). */
  unchanged: z.number(),
  /** Not in the top results at either reading. */
  notRanking: z.number(),
  /** Fewer than two readings to compare. */
  noComparison: z.number(),
  /** Newest reading is older than the window (a paused tracker): left out of dropped and improved. */
  stale: z.number(),
  /** The lists below are cut at this many each; the counts above are the real totals. */
  shownMax: z.number(),
  /** Worse position, biggest loss first; a keyword that fell out of the top results comes first. */
  dropped: z.array(item),
  /** Better position, biggest gain first; a keyword that entered the top results comes first. */
  improved: z.array(item),
});
export type RankChanges = z.output<typeof rankChangesOut>;
type Item = z.output<typeof item>;

/**
 * Compares the reading at the start of the window (the last one on or before the day `days` ago, else the oldest in the window)
 * with the newest reading, per keyword. Stored readings only. History is one reading a day, oldest first.
 */
export function compareRankHistory(keywords: RankChangeInput[], p: { days: number; now: Date; shownMax: number }) {
  const cutoff = new Date(p.now.getTime() - p.days * 86_400_000).toISOString().slice(0, 10);
  const dropped: Item[] = [];
  const improved: Item[] = [];
  let unchanged = 0;
  let notRanking = 0;
  let noComparison = 0;
  let stale = 0;
  for (const k of keywords) {
    const to = k.history[k.history.length - 1];
    const before = k.history.slice(0, -1);
    const from = [...before].reverse().find((r) => r.date <= cutoff) ?? before[0];
    if (!to || !from) {
      noComparison++;
      continue;
    }
    if (to.date < cutoff) {
      stale++;
      continue;
    }
    const row: Item = { keyword: k.keyword, fromPosition: from.position, toPosition: to.position, fromDate: from.date, toDate: to.date, change: from.position != null && to.position != null ? from.position - to.position : null };
    if (from.position === to.position) {
      if (to.position === null) notRanking++;
      else unchanged++;
    }
    else if (to.position === null || (from.position !== null && to.position > from.position)) dropped.push(row);
    else improved.push(row);
  }
  // null (fell out / entered) sorts to the front; then by size of the move.
  const size = (r: Item) => (r.change === null ? Infinity : Math.abs(r.change));
  const order = (a: Item, b: Item) => size(b) - size(a) || a.keyword.localeCompare(b.keyword);
  dropped.sort(order);
  improved.sort(order);
  return { droppedCount: dropped.length, improvedCount: improved.length, unchanged, notRanking, noComparison, stale, shownMax: p.shownMax, dropped: dropped.slice(0, p.shownMax), improved: improved.slice(0, p.shownMax) };
}
