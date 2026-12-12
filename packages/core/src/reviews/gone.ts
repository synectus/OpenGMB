import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { reviewReplies, reviews, type Db, type Tx } from "@opengmb/db";
import { REVIEWS_CONFIG } from "../config/reviews";
import { GoogleApiError, GoogleTokenRefreshError } from "../google/errors";
import type { GoogleReview, ListReviewsResponse } from "../google/client";
import { OPEN_STATUSES, transitionReply, workerAudit } from "./reply-state";

/**
 * FX16: reviews Google no longer has. Google documents that reviews.get "Returns NOT_FOUND if the review does not exist, or has been
 * deleted", but does not document that reviews.list leaves deleted reviews out, and says pages after the first can occasionally miss
 * reviews. So nothing here trusts a list: a review is marked gone only after reviews.get answered 404 for it, and a reply publish only
 * asks when the location itself still reads fine (a location that is not found is a different problem, handled by the review sync).
 */
export type GoneClient = {
  getReview?: (reviewName: string, opts?: { expectNotFound?: boolean }) => Promise<GoogleReview>;
  listReviews?: (accountName: string, locationId: string, opts?: { pageToken?: string; pageSize?: number }) => Promise<ListReviewsResponse>;
};

export type GoneLocation = { id: string; googleAccountName: string | null; googleLocationId: string | null };

/**
 * A review name carries the Google account and location it was made under (accounts/A/locations/L/reviews/R). After a location is
 * moved to another account the stored reviews keep their old names, and asking Google about them tells us nothing about the new
 * account. Only a review under the location's CURRENT account and location may be a suspect or be marked gone.
 */
export function isUnderLocation(loc: Pick<GoneLocation, "googleAccountName" | "googleLocationId">, reviewName: string): boolean {
  return Boolean(loc.googleAccountName && loc.googleLocationId && reviewName.startsWith(`${loc.googleAccountName}/${loc.googleLocationId}/reviews/`));
}

const is404 = (e: unknown) => e instanceof GoogleApiError && !(e instanceof GoogleTokenRefreshError) && e.status === 404;

/** True when Google says this review does not exist, false when it returns it, null when we cannot tell (any other error, or no client method). */
export async function googleSaysReviewGone(client: GoneClient, reviewName: string): Promise<boolean | null> {
  if (typeof client.getReview !== "function") return null;
  try {
    // expectNotFound: a 404 here is the answer we asked for, so it is not counted as a Google failure.
    await client.getReview(reviewName, { expectNotFound: true });
    return false;
  } catch (e) {
    return is404(e) ? true : null;
  }
}

/** True when a one-review list of the location succeeds (the location is found and readable), false on any error or when the client cannot list. */
export async function locationReadsFine(client: GoneClient, accountName: string, locationId: string): Promise<boolean> {
  if (typeof client.listReviews !== "function") return false;
  try {
    await client.listReviews(accountName, locationId, { pageSize: 1 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Mark one review gone (row kept, `gone_at` set; audited once) and close EVERY open reply revision of it as `review_gone` (audited per
 * revision), whether or not the review was already marked: a review marked gone earlier must not leave an open revision behind.
 * The caller has already had Google confirm it. Returns whether this call newly marked it and how many revisions it closed.
 */
export async function markReviewGone(
  tx: Tx,
  reviewId: string,
  source: "reply_publish" | "review_sync",
): Promise<{ newlyMarked: boolean; closed: number }> {
  const [marked] = await tx
    .update(reviews)
    .set({ goneAt: new Date() })
    .where(and(eq(reviews.id, reviewId), isNull(reviews.goneAt)))
    .returning({ id: reviews.id, orgId: reviews.orgId, locationId: reviews.locationId });
  const row = marked ?? (await tx.select({ id: reviews.id, orgId: reviews.orgId, locationId: reviews.locationId }).from(reviews).where(eq(reviews.id, reviewId)))[0];
  if (!row) return { newlyMarked: false, closed: 0 };
  const audit = workerAudit(tx, row.orgId);
  if (marked) {
    await audit({
      action: "review.gone",
      entityType: "review",
      entityId: row.id,
      before: { gone: false },
      after: { gone: true, locationId: row.locationId, source },
    });
  }
  const open = await tx
    .select()
    .from(reviewReplies)
    .where(and(eq(reviewReplies.reviewId, row.id), inArray(reviewReplies.status, OPEN_STATUSES)))
    .for("update");
  for (const reply of open) {
    await transitionReply(tx, {
      reply,
      to: "review_gone",
      action: "review_gone",
      set: { failureReason: "review_gone", publishRequestedBy: null, publishRequestedAt: null, warningsAcknowledged: false },
      audit,
      extra: { previousStatus: reply.status, previousFailureReason: reply.failureReason, source },
    });
  }
  return { newlyMarked: Boolean(marked), closed: open.length };
}

/** A review the location's complete list shows again after it was marked gone is back: clear `gone_at`, audited. */
export async function restoreListedReviews(tx: Tx, locationId: string, listedNames: string[]): Promise<number> {
  if (listedNames.length === 0) return 0;
  let n = 0;
  for (let i = 0; i < listedNames.length; i += 200) {
    const rows = await tx
      .update(reviews)
      .set({ goneAt: null })
      .where(and(eq(reviews.locationId, locationId), inArray(reviews.googleReviewName, listedNames.slice(i, i + 200)), isNotNull(reviews.goneAt)))
      .returning({ id: reviews.id, orgId: reviews.orgId });
    for (const r of rows) {
      await workerAudit(tx, r.orgId)({
        action: "review.gone_cleared",
        entityType: "review",
        entityId: r.id,
        before: { gone: true },
        after: { gone: false, locationId, source: "review_sync" },
      });
    }
    n += rows.length;
  }
  return n;
}

/**
 * After a COMPLETE successful list of a location (the caller passes only an untruncated, non-empty list): the stored, not-yet-gone
 * reviews of this location and its current Google account that the list did not show are suspects. Suspects not asked about within
 * `goneRecheckDays` are taken oldest-check-first (never-asked first, then newest review), up to `limit`; each is asked of Google with
 * reviews.get and its check time is stored when Google gave a definite answer. The ids Google answered not found for are returned. Errors and
 * "still there" answers leave a review alone.
 */
export async function confirmMissingReviews(
  db: Db,
  client: GoneClient,
  loc: GoneLocation,
  listedNames: string[],
  opts: { limit?: number; recheckDays?: number; now?: Date } = {},
): Promise<{ confirmed: string[]; suspects: number }> {
  const { limit = REVIEWS_CONFIG.goneRecheckPerSync, recheckDays = REVIEWS_CONFIG.goneRecheckDays, now = new Date() } = opts;
  if (typeof client.getReview !== "function" || listedNames.length === 0) return { confirmed: [], suspects: 0 };
  const listed = new Set(listedNames);
  const stored = await db
    .select({ id: reviews.id, name: reviews.googleReviewName, checkedAt: reviews.goneCheckedAt })
    .from(reviews)
    .where(and(eq(reviews.locationId, loc.id), isNull(reviews.goneAt)))
    .orderBy(sql`${reviews.goneCheckedAt} asc nulls first`, desc(reviews.createTime), asc(reviews.id));
  const cutoff = now.getTime() - recheckDays * 86_400_000;
  const suspects = stored.filter((r) => isUnderLocation(loc, r.name) && !listed.has(r.name) && (!r.checkedAt || r.checkedAt.getTime() <= cutoff));
  const confirmed: string[] = [];
  for (const s of suspects.slice(0, limit)) {
    const answer = await googleSaysReviewGone(client, s.name);
    // Only a definite answer (404 or "still there") counts as a check; an error is not an answer and stops this run (Google is likely having a problem).
    if (answer === null) break;
    await db.update(reviews).set({ goneCheckedAt: now }).where(eq(reviews.id, s.id));
    if (answer === true) confirmed.push(s.id);
  }
  return { confirmed, suspects: suspects.length };
}
