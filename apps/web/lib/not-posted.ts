// OM1: replies approved before approving posted ("approved" and never queued). One list, one click per
// row, and "Post all" for the rows that are safe. Server side only: it reads core's text check.
import { legacyReplySkip, type reviewRepliesListQueue } from "@opengmb/core";
import type { LegacySkip, NotPostedRow } from "./not-posted-types";

export type { NotPostedRow };

type QueueItem = Awaited<ReturnType<typeof reviewRepliesListQueue.handler>>["items"][number];

/** Only replies nobody queued: an approved reply with a publish request is already on its way. */
export function notPostedRows(items: QueueItem[]): NotPostedRow[] {
  return items
    .filter((i) => i.reply.status === "approved" && !i.reply.publishPending)
    .map((i) => ({
      replyId: i.reply.id,
      workspaceName: i.review.workspaceName,
      locationName: i.review.locationName,
      rating: i.review.rating,
      reviewer: i.review.reviewerDisplayName,
      review: i.review.comment,
      reply: i.reply.body,
      approvedAt: i.reply.approvedAt,
      skip: legacyReplySkip({ body: i.reply.body, googleReply: i.review.googleReply }),
    }));
}

/** What "Post all" will post, and what it leaves, by reason. */
export function postAllPlan(rows: NotPostedRow[]): { post: NotPostedRow[]; skipped: Record<LegacySkip, number> } {
  const skipped: Record<LegacySkip, number> = { notes: 0, already_replied: 0 };
  for (const r of rows) if (r.skip) skipped[r.skip] += 1;
  return { post: rows.filter((r) => r.skip === null), skipped };
}
