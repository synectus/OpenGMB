import { asc, gte, inArray, lt, sql } from "drizzle-orm";
import { statusSamples, type Db } from "@opengmb/db";
import { STATUS } from "../config/status";
import { isCommunity } from "../edition";
import type { PartSeverity, StatusRow } from "./types";
import { sanitizeMessage } from "../monitoring/sanitize";

/** The worker's state from its heartbeat age: null when no heartbeat was ever recorded. */
export function workerSeverity(lastHeartbeat: Date | null, now: Date): PartSeverity | null {
  if (!lastHeartbeat) return null;
  const age = now.getTime() - lastHeartbeat.getTime();
  if (age <= STATUS.workerOkMs) return 0;
  return age <= STATUS.workerDegradedMs ? 1 : 2;
}

/** True when the server talks to the real Google (not the mock). Only then are Google answers counted or shown. */
export const isLiveGoogleMode = (): boolean => process.env.GOOGLE_BUSINESS_API_MODE?.trim() === "live";

const slotOf = (d: Date) => new Date(Math.floor(d.getTime() / STATUS.slotMs) * STATUS.slotMs);

/**
 * One small upsert into the slot containing `now`. Idempotent: each part keeps the worst state seen
 * (greatest ignores null, so a part nobody observed stays null). Never throws: a status write must not
 * break the loop that makes it.
 */
export async function recordStatusSample(
  db: Db,
  observed: Partial<Record<"web" | "worker" | "database", PartSeverity>>,
  now: Date = new Date(),
): Promise<void> {
  // The community edition has no status page: no samples (the table stays, empty).
  if (isCommunity()) return;
  try {
    const v = { web: observed.web ?? null, worker: observed.worker ?? null, database: observed.database ?? null };
    await db
      .insert(statusSamples)
      .values({ slotStart: slotOf(now), ...v, updatedAt: now })
      .onConflictDoUpdate({
        target: statusSamples.slotStart,
        set: {
          web: sql`greatest(${statusSamples.web}, excluded.web)`,
          worker: sql`greatest(${statusSamples.worker}, excluded.worker)`,
          database: sql`greatest(${statusSamples.database}, excluded.database)`,
          updatedAt: now,
        },
      });
  } catch (e) {
    console.error("[status] could not record a sample", e instanceof Error ? sanitizeMessage(e.message) : e);
  }
}

// Google answers are counted in memory and written in one upsert per process per minute, never one per call.
const FLUSH_AFTER_MS = 60_000;
const pending = new Map<number, { ok: number; failed: number }>();
let timer: ReturnType<typeof setTimeout> | null = null;

/** Counts one Google answer for the slot of `now`. Live mode only; a no-op otherwise. Synchronous and cheap. */
export function recordGoogleOutcome(db: Db, outcome: "ok" | "failed", now: Date = new Date()): void {
  if (!isLiveGoogleMode() || isCommunity()) return;
  const slot = slotOf(now).getTime();
  const c = pending.get(slot) ?? { ok: 0, failed: 0 };
  c[outcome]++;
  pending.set(slot, c);
  if (!timer) {
    timer = setTimeout(() => {
      timer = null;
      void flushGoogleOutcomes(db);
    }, FLUSH_AFTER_MS);
    timer.unref?.();
  }
}

/** Writes the buffered counts: one upsert per buffered slot (normally one). Never throws; on failure the counts are dropped. */
export async function flushGoogleOutcomes(db: Db): Promise<void> {
  const batch = [...pending];
  pending.clear();
  for (const [slot, c] of batch) {
    try {
      await db
        .insert(statusSamples)
        .values({ slotStart: new Date(slot), googleOk: c.ok, googleFailed: c.failed })
        .onConflictDoUpdate({
          target: statusSamples.slotStart,
          set: {
            googleOk: sql`${statusSamples.googleOk} + ${c.ok}`,
            googleFailed: sql`${statusSamples.googleFailed} + ${c.failed}`,
            updatedAt: new Date(),
          },
        });
    } catch (e) {
      console.error("[status] could not record Google answers", e instanceof Error ? sanitizeMessage(e.message) : e);
    }
  }
}

/** Deletes samples older than the retention, at most one day's worth (288 rows) per call, by the primary key. */
export async function pruneStatusSamples(db: Db, now: Date = new Date()): Promise<number> {
  if (isCommunity()) return 0;
  const cutoff = new Date(now.getTime() - STATUS.retentionDays * 86_400_000);
  const old = db
    .select({ s: statusSamples.slotStart })
    .from(statusSamples)
    .where(lt(statusSamples.slotStart, cutoff))
    .orderBy(asc(statusSamples.slotStart))
    .limit(288);
  const gone = await db.delete(statusSamples).where(inArray(statusSamples.slotStart, old)).returning({ s: statusSamples.slotStart });
  return gone.length;
}

/** The last `incidentDays` days of samples (plus one slot, so a full 90 days of history is recognisable), oldest first. At most 90 x 288 + 1 rows: the cost of a read is fixed. */
export async function readStatusRows(db: Db, now: Date): Promise<StatusRow[]> {
  const from = new Date(now.getTime() - STATUS.incidentDays * 86_400_000 - STATUS.slotMs);
  const rows = await db
    .select()
    .from(statusSamples)
    .where(gte(statusSamples.slotStart, from))
    .orderBy(asc(statusSamples.slotStart))
    .limit((STATUS.incidentDays * 86_400_000) / STATUS.slotMs + 2);
  return rows.map((r) => ({
    slotStart: r.slotStart,
    web: r.web,
    worker: r.worker,
    database: r.database,
    googleOk: r.googleOk,
    googleFailed: r.googleFailed,
  }));
}
