import { MONITORING } from "./monitoring";

/**
 * ST1: public status history. Every number here is our own choice (no external source): how finely the
 * service is sampled, how bars and incidents are drawn from the samples, and how long samples are kept.
 */
export const STATUS = {
  /** One sample row per slot. */
  slotMs: 5 * 60_000,
  /** One bar covers this long, aligned to 00:00 UTC (so 00, 03, 06 ...). */
  barMs: 3 * 3_600_000,
  /** Days of bars drawn per part. */
  barDays: 7,
  /** Days of incidents listed. */
  incidentDays: 90,
  /** Samples older than this are deleted. One day more than the incident window. */
  retentionDays: 91,
  /** A worker heartbeat up to this old is "operational". The same threshold that raises the worker-down alert. */
  workerOkMs: MONITORING.workerStaleMs,
  /** Up to this old is "degraded", older is "down". */
  workerDegradedMs: 30 * 60_000,
  google: {
    /** A verdict about Google needs at least this many counted calls (fewer: no data, never a colour). */
    minTotal: 20,
    /** ... and a bad verdict needs at least this many failed answers. */
    minFailed: 10,
    /** failed / (ok + failed) at least this is "degraded" (given the minimums). */
    degradedRatio: 0.1,
    /** ... and at least this is "down". */
    downRatio: 0.5,
    /** The current-state badge adds up the last this many minutes. */
    currentWindowMs: 30 * 60_000,
    /** A Google incident needs this many bad slots (each meeting the minimums), 15 minutes. */
    minBadSlots: 3,
  },
  incident: {
    /** A bad stretch needs at least this many bad slots to count (10 minutes). */
    minBadSlots: 2,
    /** Slots without an observation of the part that a bad stretch may span. */
    maxGapSlots: 1,
    /** This many consecutive slots without a record make a "not recorded" incident. */
    notRecordedSlots: 3,
  },
  /** The page and /api/status share one cached read for this long. */
  cacheMs: 60_000,
} as const;
