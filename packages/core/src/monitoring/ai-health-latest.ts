import { and, desc, eq, lt } from "drizzle-orm";
import { jobRunStatuses, jobRuns, type Db, type Tx } from "@opengmb/db";

/** The AI health job (worker, daily 02:45 UTC) records each run in job_runs under this key. */
export const AI_HEALTH_JOB = "ai_health";
/** The job runs daily; a latest run older than this means it stopped. */
export const AI_HEALTH_STALE_MS = 36 * 3_600_000;

export type AiHealthRun = { status: (typeof jobRunStatuses)[number]; note: string | null; error: string | null; startedAt: Date };

/**
 * The LATEST run of the daily AI health check at any time (not a day's window: today's 02:45 run would show a day late), or null when
 * none was recorded. One reader for the System health page and the daily admin email.
 */
export async function latestAiHealthRun(db: Db | Tx, before?: Date): Promise<AiHealthRun | null> {
  const [run] = await db
    .select({ status: jobRuns.status, note: jobRuns.note, error: jobRuns.error, startedAt: jobRuns.startedAt })
    .from(jobRuns)
    .where(and(eq(jobRuns.job, AI_HEALTH_JOB), before ? lt(jobRuns.startedAt, before) : undefined))
    .orderBy(desc(jobRuns.startedAt))
    .limit(1);
  return run ?? null;
}
