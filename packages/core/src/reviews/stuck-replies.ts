import { and, eq, lt, sql } from "drizzle-orm";
import { reviewReplies, type Db } from "@opengmb/db";
import { REPLY_PUBLISH_QUEUE } from "./reply-jobs";
import { transitionReply, workerAudit } from "./reply-state";

export const REPLY_STUCK_SWEEP_QUEUE = "reviewReplies.stuckSweep";
/** Every 30 minutes. */
export const REPLY_STUCK_SWEEP_CRON = "*/30 * * * *";
/** A queued reply with no live job for this long is given up on: it shows as Not posted with Try again. */
export const REPLY_STUCK_AFTER_MS = 6 * 60 * 60_000;
export const REPLY_STUCK_REASON = "publish_lost";

/**
 * OM1: approving queues the post in the same transaction, so a queued reply whose job has vanished (a pg-boss
 * retention purge, a restored database) would sit "being posted" for ever. Marks such replies failed so a
 * person can retry. A job that is waiting, retrying or running (including one deferred 30 minutes by a blocked
 * account) counts as alive. Returns how many it failed.
 */
export async function sweepStuckReplies(db: Db, deps: { now?: Date; olderThanMs?: number } = {}): Promise<number> {
  const now = deps.now ?? new Date();
  const cutoff = new Date(now.getTime() - (deps.olderThanMs ?? REPLY_STUCK_AFTER_MS));
  const stuck = await db
    .select()
    .from(reviewReplies)
    .where(
      and(
        eq(reviewReplies.status, "approved"),
        lt(reviewReplies.publishRequestedAt, cutoff),
        sql`not exists (select 1 from pgboss.job j where j.name = ${REPLY_PUBLISH_QUEUE} and j.data->>'replyId' = ${reviewReplies.id}::text and j.state in ('created', 'retry', 'active'))`,
      ),
    )
    .limit(200);
  let failed = 0;
  for (const reply of stuck) {
    await db.transaction(async (tx) => {
      const [fresh] = await tx.select().from(reviewReplies).where(eq(reviewReplies.id, reply.id)).for("update");
      // Rechecked under the lock: a retry or a new approval since the select moves publishRequestedAt.
      if (!fresh || fresh.status !== "approved" || !fresh.publishRequestedAt || fresh.publishRequestedAt >= cutoff) return;
      await transitionReply(tx, {
        reply: fresh,
        to: "failed",
        action: "failed",
        set: { failureReason: REPLY_STUCK_REASON },
        audit: workerAudit(tx, fresh.orgId),
        extra: { stage: "sweep", reason: REPLY_STUCK_REASON },
      });
      failed += 1;
    });
  }
  return failed;
}
