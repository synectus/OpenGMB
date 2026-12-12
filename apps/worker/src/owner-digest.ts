import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  NEGATIVE_REVIEW_MAX_STARS,
  PLATFORM_EMAIL_BRAND,
  feedItems,
  isOwnerMode,
  needsYouSql,
  oneLine,
  renderBrandedEmail,
  replyRestrictions,
  replyStageSql,
  reviewDeepLink,
  type AccountKind,
} from "@opengmb/core";
import { locations, organizations, reviews, type Db } from "@opengmb/db";

/**
 * OM8: the owner's morning email. It replaces only the render of the daily digest for people whose Home shows the This week
 * feed; who gets a digest, when, and the claim that keeps it to one a day are untouched (digest.ts). Counts and rows use the
 * shared reply-stage rule (`needsYouSql`), so a review marked "no reply needed" is not here.
 */

export type OwnerReview = {
  id: string;
  rating: number | null;
  reviewer: string | null;
  locationName: string;
  /** FX15: a healthcare, legal or unknown-category location. Its reviews appear as a count and one link, never by name or text. */
  restricted: boolean;
  /** Home's feed shows this review as a card. */
  onFeed: boolean;
  /** A reply is drafted and waiting for a person to check it. */
  draft: boolean;
};

const MAX_ROWS = 8;
const MAX_REFS = 500;
/** Reviews read to work out which ones Home's feed shows. The newest 200 that wait for a reply: Home itself reads 25 + 25, so a review beyond this is far down the feed and its link goes to Reviews. */
const FEED_POOL = 200;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function renderOwnerDigest(
  reviewRows: OwnerReview[],
  others: { label: string; n: number }[],
  appUrl: string,
) {
  const n = reviewRows.length;
  const ready = reviewRows.filter((r) => r.draft).length;
  const heading = `${plural(n, "new review", "new reviews")}${ready > 0 ? `, ${plural(ready, "reply", "replies")} ready` : ""}`;
  const open = reviewRows.filter((r) => !r.restricted);
  const restricted = reviewRows.filter((r) => r.restricted);
  const shown = open.slice(0, MAX_ROWS);
  const lines = shown.map((r) => {
    const stars = r.rating === null ? "A review" : plural(r.rating, "star", "stars");
    const who = r.reviewer ? oneLine(r.reviewer, 60) : "a customer";
    return `${stars} from ${who} at ${oneLine(r.locationName, 80)}: ${new URL(reviewDeepLink(r.id, r.onFeed), appUrl).href}`;
  });
  const left = open.length - shown.length;
  if (left > 0) lines.push(`and ${left} more: ${new URL("/reviews?replied=no", appUrl).href}`);
  if (restricted.length > 0) {
    const places = [...new Set(restricted.map((r) => oneLine(r.locationName, 80)))].sort().join(", ");
    lines.push(`${plural(restricted.length, "review", "reviews")} at ${places}, open them in OpenGMB: ${new URL("/reviews?replied=no", appUrl).href}`);
  }
  const { html, text } = renderBrandedEmail(PLATFORM_EMAIL_BRAND, {
    heading,
    paragraphs: [
      ready > 0
        ? `${plural(n, "review still needs", "reviews still need")} a reply. ${ready === 1 ? "One has" : `${ready} have`} a reply ready for you to check.`
        : `${plural(n, "review still needs", "reviews still need")} a reply.`,
    ],
    blocks: [{ lines }, ...(others.length ? [{ list: others.map((o) => `${o.label}: ${o.n}`), label: "Also new:" }] : [])],
    cta: { label: "Open OpenGMB", url: appUrl },
    footer: ["You get this email because you have unread notifications in OpenGMB."],
  });
  return { subject: `OpenGMB: ${heading}`, html, text };
}

/**
 * The organizations where Home renders the owner feed for a person who can read reviews: the one rule `isOwnerMode` (owner-mode.ts)
 * over the account's answer and its active locations. Staff memberships cover the whole organization, so the unswitched Home is
 * every active location. People in a client role have a separate client view instead and never come here.
 */
export async function ownerFeedOrgs(db: Db, orgIds: string[]): Promise<Set<string>> {
  if (orgIds.length === 0) return new Set();
  const [orgs, active] = await Promise.all([
    db.select({ id: organizations.id, kind: organizations.accountKind }).from(organizations).where(inArray(organizations.id, orgIds)),
    db
      .select({ orgId: locations.orgId, n: sql<number>`count(*)::int` })
      .from(locations)
      .where(and(inArray(locations.orgId, orgIds), eq(locations.status, "active")))
      .groupBy(locations.orgId),
  ]);
  const count = new Map(active.map((a) => [a.orgId, a.n]));
  return new Set(orgs.filter((o) => isOwnerMode({ accountKind: o.kind as AccountKind | null, activeLocations: count.get(o.id) ?? 0 })).map((o) => o.id));
}

export type ReviewRef = { orgId: string; reviewId?: string; locationId?: string; googleReviewName?: string };

/** The reviews (still needing a reply) that the given unread notifications are about, with what the email needs to say about each. */
export async function ownerReviewRows(db: Db, orgId: string, refs: ReviewRef[]): Promise<OwnerReview[]> {
  // One person's unread notifications for a day: far below these caps; they only bound the query if something goes wrong.
  const ids = [...new Set(refs.flatMap((r) => (r.reviewId ? [r.reviewId] : [])))].slice(0, MAX_REFS);
  const byName = refs.filter((r) => r.locationId && r.googleReviewName).slice(0, MAX_REFS);
  const match = [
    ...(ids.length ? [inArray(reviews.id, ids)] : []),
    ...byName.map((r) => and(eq(reviews.locationId, r.locationId!), eq(reviews.googleReviewName, r.googleReviewName!))),
  ];
  if (match.length === 0) return [];
  const sel = {
    id: reviews.id,
    rating: reviews.starRating,
    reviewer: reviews.reviewerDisplayName,
    anonymous: reviews.reviewerIsAnonymous,
    locationId: locations.id,
    locationName: locations.name,
    workspaceId: locations.workspaceId,
    category: locations.primaryCategory,
    stage: replyStageSql,
  };
  const mine = await db
    .select(sel)
    .from(reviews)
    .innerJoin(locations, eq(locations.id, reviews.locationId))
    .where(and(eq(reviews.orgId, orgId), eq(locations.status, "active"), needsYouSql, sql`(${sql.join(match, sql` or `)})`))
    .orderBy(desc(reviews.createTime));
  if (mine.length === 0) return [];

  // The cards Home shows: the same pick (low stars first, capped), with the same negative limit Home uses (attention.counts' negativeMaxStars is this constant).
  const pool = await db
    .select({ id: reviews.id, rating: reviews.starRating, replyStage: replyStageSql })
    .from(reviews)
    .innerJoin(locations, eq(locations.id, reviews.locationId))
    .where(and(eq(reviews.orgId, orgId), eq(locations.status, "active"), inArray(replyStageSql, ["needs_reply", "draft", "blocked"])))
    .orderBy(desc(reviews.createTime))
    .limit(FEED_POOL);
  const onFeed = new Set(feedItems(pool, false, NEGATIVE_REVIEW_MAX_STARS).cards.map((c) => c.id));

  // Unknown is restricted (the OM3 rule): a failed lookup restricts every location.
  const restricted = new Map<string, boolean>();
  try {
    const locs = [...new Map(mine.map((r) => [r.locationId, { id: r.locationId, orgId, workspaceId: r.workspaceId, primaryCategory: r.category }])).values()];
    for (const [id, v] of await db.transaction((tx) => replyRestrictions(tx, locs))) restricted.set(id, v.restricted);
  } catch (e) {
    console.error("[worker] owner digest restriction lookup failed, treating every location as restricted", e);
  }
  return mine.map((r) => ({
    id: r.id,
    rating: r.rating,
    reviewer: r.anonymous ? null : r.reviewer,
    locationName: r.locationName,
    restricted: restricted.get(r.locationId) ?? true,
    onFeed: onFeed.has(r.id) && r.stage !== "failed",
    draft: r.stage === "draft",
  }));
}
