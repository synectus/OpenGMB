// Public status page logic (H7, ST1). Pure mapping plus a short cache. Nothing here knows how the signals
// are read (readServiceSignals and readStatusRows in @opengmb/core), and nothing leaves it except a coarse state per part,
// its bars and the incident list: no ids, versions, host names, counts or error text.

import {
  MONITORING,
  STATUS,
  googleSlotState,
  isLiveGoogleMode,
  toBars,
  toIncidents,
  workerSeverity,
  type Bar,
  type Incident,
  type PartKey,
  type ServiceSignals,
  type StatusRow,
} from "@opengmb/core";

export type PartState = "up" | "delayed" | "down" | "unknown";
export type PublicStatus = {
  checkedAt: string;
  /** web, worker, database, and (live Google mode only) google, which is upstream of us. */
  parts: { key: PartKey; label: string; state: PartState; upstream: boolean; bars: Bar[] }[];
  /** Derived from the samples, newest first, last 90 days. */
  incidents: Incident[];
  /** Our own parts only: Google being down does not make us "down". */
  overall: "ok" | "degraded" | "down";
  /** How much of the 90-day incident window the samples cover: none (nothing recorded), partial, or full (oldest sample is at least 90 days old). Not published in the JSON. */
  history: "none" | "partial" | "full" | "unreadable";
};
/** What the cache reads each time it refills: the live signals and the stored samples. */
/** `rows` is null when only the history read failed: the signals (database up) still stand. */
export type StatusReading = { signals: ServiceSignals; rows: StatusRow[] | null };

/** The worker is "running" while its heartbeat is newer than H2's threshold (the same one that raises the alert). */
export const WORKER_STALE_MS = MONITORING.workerStaleMs;
/** Cached for this long, so the page and the JSON cannot be used to put load on the database. */
export const STATUS_CACHE_MS = STATUS.cacheMs;

export const STATE_TEXT: Record<PartState, string> = {
  up: "Running normally",
  delayed: "Partly working",
  down: "Not working",
  unknown: "No data",
};

export const PART_LABEL: Record<PartKey, string> = {
  web: "Web app",
  worker: "Background worker",
  database: "Database",
  google: "Google Business Profile API",
};

const FROM_SEVERITY: Record<0 | 1 | 2, PartState> = { 0: "up", 1: "delayed", 2: "down" };

export function workerState(last: Date | null, now: Date): PartState {
  const s = workerSeverity(last, now);
  return s === null ? "unknown" : FROM_SEVERITY[s];
}

/** Google's state right now: the answers of the last 30 minutes summed and judged with the same minimums as a bar; no verdict is "unknown". */
function googleNow(rows: StatusRow[], now: Date): PartState {
  const from = now.getTime() - STATUS.google.currentWindowMs;
  let ok = 0;
  let failed = 0;
  for (const r of rows)
    if (r.slotStart.getTime() > from) {
      ok += r.googleOk;
      failed += r.googleFailed;
    }
  const s = googleSlotState(ok, failed);
  return s === null ? "unknown" : FROM_SEVERITY[s];
}

export function toPublicStatus(
  s: ServiceSignals | null,
  now: Date,
  history: { rows: StatusRow[] | null; googleLive: boolean } = { rows: [], googleLive: false },
): PublicStatus {
  // A null signal set means the read itself failed: the database cannot be reached.
  const database: PartState = s?.databaseUp ? "up" : "down";
  const worker: PartState = database === "down" ? "unknown" : workerState(s?.workerLastActivityAt ?? null, now);
  const keys: PartKey[] = history.googleLive ? ["web", "worker", "database", "google"] : ["web", "worker", "database"];
  const rows = history.rows ?? [];
  const bars = toBars(rows, now, keys);
  const state: Record<PartKey, PartState> = {
    web: "up",
    worker,
    database,
    google: history.googleLive ? googleNow(rows, now) : "unknown",
  };
  const parts: PublicStatus["parts"] = keys.map((key) => ({
    key,
    label: PART_LABEL[key],
    state: state[key],
    upstream: key === "google",
    bars: bars[key],
  }));
  const overall = database === "down" ? "down" : worker === "up" ? "ok" : "degraded";
  const oldest = rows.reduce((m, r) => Math.min(m, r.slotStart.getTime()), Infinity);
  // The read goes back 90 days plus one slot, so a full history has an oldest row at least 90 days minus one slot old.
  const covered =
    history.rows === null
      ? "unreadable"
      : rows.length === 0
        ? "none"
        : now.getTime() - oldest >= STATUS.incidentDays * 86_400_000 - STATUS.slotMs
          ? "full"
          : "partial";
  return { checkedAt: now.toISOString(), parts, incidents: toIncidents(rows, now, keys), overall, history: covered };
}

export const OVERALL_TEXT: Record<PublicStatus["overall"], string> = {
  ok: "Everything is running normally.",
  degraded: "Some background work may be late. The app itself is up.",
  down: "We are having a problem. Please try again in a few minutes.",
};

/** A cache with a single in-flight read: callers inside the window share one result and one query. */
export function createStatusCache(
  read: () => Promise<StatusReading>,
  ttlMs = STATUS_CACHE_MS,
  clock: () => number = Date.now,
) {
  let value: { at: number; status: PublicStatus } | null = null;
  let inflight: Promise<PublicStatus> | null = null;
  return function get(): Promise<PublicStatus> {
    if (value && clock() - value.at < ttlMs) return Promise.resolve(value.status);
    inflight ??= read()
      .then((r) => toPublicStatus(r.signals, new Date(clock()), { rows: r.rows, googleLive: isLiveGoogleMode() }))
      // A failed read: database down, every bar "no data" (nothing was inspected, so nothing is shown as fine).
      .catch(() => toPublicStatus(null, new Date(clock()), { rows: [], googleLive: isLiveGoogleMode() }))
      .then((status) => {
        value = { at: clock(), status };
        return status;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };
}
