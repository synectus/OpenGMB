import { and, eq, inArray, sql } from "drizzle-orm";
import { reviews, type Tx } from "@opengmb/db";
import { writeAudit } from "../audit";
import type { GoogleReview } from "../google/client";

const CHUNK = 200;

export type ReviewLocation = { id: string; orgId: string; workspaceId: string };
export type UpsertCounts = { inserted: number; updated: number };
/** A review row this upsert actually wrote (inserted or changed), with what it held before. */
export type ReviewChange = {
  reviewId: string;
  wasInserted: boolean;
  rating: number | null;
  /** Null when inserted, or when the stored row had no rating. */
  previousRating: number | null;
  createTime: Date;
  updateTime: Date;
};

const MAX_PHOTO_URL = 2048;

/**
 * Google's reviewer photo URL if it is an https URL of a sane length, else null (never stored for anonymous reviewers).
 * Stored without the query string and without Google's trailing size suffix (`=s120-c`, `=w60-h60-p`): Google can serve
 * the same photo under a different size or query on each fetch, and that must not count as a change (it would rewrite
 * every photo row on every sync).
 */
export function reviewerPhotoUrl(r: GoogleReview): string | null {
  const u = r.reviewer?.profilePhotoUrl;
  if (r.reviewer?.isAnonymous || !u || u.length > MAX_PHOTO_URL) return null;
  try {
    const url = new URL(u);
    if (url.protocol !== "https:") return null;
    url.search = "";
    url.hash = "";
    return url.toString().replace(/=[swh]\d[\w-]*$/i, "");
  } catch {
    return null;
  }
}

function toRow(loc: ReviewLocation, r: GoogleReview, now: Date) {
  const reply = r.reviewReply?.comment ? r.reviewReply : null;
  return {
    orgId: loc.orgId,
    workspaceId: loc.workspaceId,
    locationId: loc.id,
    googleReviewName: r.name,
    reviewerDisplayName: r.reviewer?.displayName ?? null,
    reviewerIsAnonymous: r.reviewer?.isAnonymous ?? false,
    reviewerPhotoUrl: reviewerPhotoUrl(r),
    starRating: r.starRating,
    comment: r.comment ? r.comment : null,
    createTime: new Date(r.createTime),
    updateTime: new Date(r.updateTime),
    replyComment: reply?.comment ?? null,
    replyUpdateTime: reply ? new Date(reply.updateTime) : null,
    replyState: reply?.reviewReplyState ?? null,
    replyPolicyViolation: reply?.policyViolation ?? null,
    syncedAt: now,
  };
}

/**
 * Insert new reviews and update changed ones, keyed on `google_review_name`. Google is the source
 * of truth, reply included (a reply made in the Google UI counts). An existing row is touched only
 * when the incoming copy is not older (`update_time`) AND something differs, so re-running a sync
 * changes nothing and a stale Pub/Sub fetch cannot overwrite a newer row. `org_id`, `workspace_id`
 * and `location_id` are never rewritten by an update.
 */
export async function upsertReviews(
  tx: Tx,
  loc: ReviewLocation,
  incoming: GoogleReview[],
): Promise<UpsertCounts> {
  const { inserted, updated } = await upsertReviewsWithChanges(tx, loc, incoming);
  return { inserted, updated };
}

/** Same as `upsertReviews`, also returning one `ReviewChange` per row actually written. */
export async function upsertReviewsWithChanges(
  tx: Tx,
  loc: ReviewLocation,
  incoming: GoogleReview[],
): Promise<UpsertCounts & { changes: ReviewChange[] }> {
  const now = new Date();
  // The same review twice in one batch would hit "cannot affect row a second time": keep the newest.
  const byName = new Map<string, GoogleReview>();
  for (const r of incoming) {
    const prev = byName.get(r.name);
    if (!prev || Date.parse(r.updateTime) >= Date.parse(prev.updateTime)) byName.set(r.name, r);
  }
  const list = [...byName.values()];
  let inserted = 0;
  let updated = 0;
  const changes: ReviewChange[] = [];
  for (let i = 0; i < list.length; i += CHUNK) {
    const rows = list.slice(i, i + CHUNK).map((r) => toRow(loc, r, now));
    const before = new Map(
      (
        await tx
          .select({ name: reviews.googleReviewName, rating: reviews.starRating, noReplyAt: reviews.noReplyAt })
          .from(reviews)
          .where(
            and(
              eq(reviews.locationId, loc.id),
              inArray(
                reviews.googleReviewName,
                rows.map((r) => r.googleReviewName),
              ),
            ),
          )
      ).map((r) => [r.name, r]),
    );
    const out = await tx
      .insert(reviews)
      .values(rows)
      .onConflictDoUpdate({
        target: [reviews.locationId, reviews.googleReviewName],
        set: {
          reviewerDisplayName: sql`excluded.reviewer_display_name`,
          reviewerIsAnonymous: sql`excluded.reviewer_is_anonymous`,
          reviewerPhotoUrl: sql`excluded.reviewer_photo_url`,
          starRating: sql`excluded.star_rating`,
          comment: sql`excluded.comment`,
          createTime: sql`excluded.create_time`,
          updateTime: sql`excluded.update_time`,
          replyComment: sql`excluded.reply_comment`,
          replyUpdateTime: sql`excluded.reply_update_time`,
          replyState: sql`excluded.reply_state`,
          replyPolicyViolation: sql`excluded.reply_policy_violation`,
          syncedAt: sql`excluded.synced_at`,
          // OM5: a customer who edits their review (new stars or text) brings it back: "no reply needed" was a call about the old text.
          noReplyAt: sql`case when excluded.star_rating is distinct from ${reviews.starRating} or excluded.comment is distinct from ${reviews.comment} then null else ${reviews.noReplyAt} end`,
          noReplyBy: sql`case when excluded.star_rating is distinct from ${reviews.starRating} or excluded.comment is distinct from ${reviews.comment} then null else ${reviews.noReplyBy} end`,
        },
        setWhere: sql`excluded.update_time >= ${reviews.updateTime} and (
          excluded.update_time > ${reviews.updateTime}
          or excluded.reply_comment is distinct from ${reviews.replyComment}
          or excluded.reply_update_time is distinct from ${reviews.replyUpdateTime}
          or excluded.reply_state is distinct from ${reviews.replyState}
          or excluded.reply_policy_violation is distinct from ${reviews.replyPolicyViolation}
          or excluded.reviewer_photo_url is distinct from ${reviews.reviewerPhotoUrl}
        )`,
      })
      .returning({
        id: reviews.id,
        name: reviews.googleReviewName,
        rating: reviews.starRating,
        noReplyAt: reviews.noReplyAt,
        createTime: reviews.createTime,
        updateTime: reviews.updateTime,
        wasInserted: sql<boolean>`(xmax = 0)`,
      });
    for (const o of out) {
      if (o.wasInserted) inserted++;
      else updated++;
      const prev = before.get(o.name);
      if (!o.wasInserted && prev?.noReplyAt && o.noReplyAt === null) {
        await writeAudit(tx, {
          orgId: loc.orgId,
          actorUserId: null,
          actorType: "system",
          surface: "worker", // the sync runs in the worker; the manual sync action queues it there
          action: "review.no_reply_cleared",
          entityType: "review",
          entityId: o.id,
          before: { noReplyAt: prev.noReplyAt.toISOString() },
          after: { noReplyAt: null, reason: "review_edited" },
        });
      }
      changes.push({
        reviewId: o.id,
        wasInserted: o.wasInserted,
        rating: o.rating,
        previousRating: prev?.rating ?? null,
        createTime: o.createTime,
        updateTime: o.updateTime,
      });
    }
  }
  return { inserted, updated, changes };
}
