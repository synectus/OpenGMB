import Link from "next/link";
import { reviewDeepLink } from "@opengmb/core/owner-feed";
import { getTranslations } from "next-intl/server";
import type { aiVoiceRestrictions, reviewsAnalytics, reviewsList, reviewRepliesListMany } from "@opengmb/core";
import { ageText, withWs } from "../../../lib/home";
import { scopeFilter, type Scope } from "../../../lib/scope";
import { FEED_FETCH, aiRestrictedFrom, feedItems, mergeById, weekRange } from "../../../lib/this-week";
import { aiVoice_restrictions, reviewReplies_listMany, reviews_analytics, reviews_list } from "../../../app/_generated/actions";
import { GoTo } from "../../focus-target";
import { secondaryButtonClass } from "../../ui";
import { FeedCard } from "./review-card";
import type { ReplyData } from "../../reply-panel";

type Handler<T extends { handler: (...a: never[]) => unknown }> = Awaited<ReturnType<T["handler"]>>;

/**
 * OM5: Home's "This week". Counts for the last 7 days, then the newest reviews that still need a reply, each with its draft
 * (when one exists) and the buttons to post, edit or skip it. `waiting` is Home's own number of reviews to answer, so it
 * matches the sidebar badge. Every read here is the one the Reviews page makes, so scope and roles are the same.
 */
export async function ThisWeek({ focusId, scope, waiting, now, locations, negativeMax, allClear }: { focusId?: string; scope: Scope; waiting: number; now: number; locations: number; negativeMax: number; allClear: boolean }) {
  const t = await getTranslations("home.thisWeek");
  const th = await getTranslations("home");
  const ws = scope.urlWs ?? null;
  const filter = scopeFilter(scope);
  const [listRes, lowRes, weekRes] = await Promise.all([
    reviews_list({ ...filter, replied: false, limit: FEED_FETCH }),
    // The low-rated ones are pinned first, so fetch them on their own: an old 2-star review is not lost behind 25 newer ones.
    reviews_list({ ...filter, replied: false, ratings: Array.from({ length: negativeMax }, (_, i) => i + 1), limit: FEED_FETCH }),
    reviews_analytics({ ...filter, ...weekRange(now) }),
  ]);
  const list = listRes.ok ? (listRes.data as Handler<typeof reviewsList>) : null;
  const week = weekRes.ok ? (weekRes.data as Handler<typeof reviewsAnalytics>).current : null;
  const low = lowRes.ok ? (lowRes.data as Handler<typeof reviewsList>) : null;
  const { cards, more } = feedItems(mergeById(low?.items ?? [], list?.items ?? []), list?.nextCursor != null || low?.nextCursor != null, negativeMax);

  // A link to a reply card (OM8): when the card is not here, Reviews opens the same review.
  if (focusId && !cards.some((c) => c.id === focusId)) return <GoTo href={withWs(reviewDeepLink(focusId, false), ws)} />;

  // One read for every card's reply state and what this person may do, one for the AI restriction of their locations (FX15).
  const replies = new Map<string, ReplyData>();
  const restricted = new Map<string, boolean>();
  if (cards.length > 0) {
    const [repliesRes, restrictionsRes] = await Promise.all([
      reviewReplies_listMany({ reviewIds: cards.map((c) => c.id) }),
      aiVoice_restrictions({ locationIds: [...new Set(cards.map((c) => c.location.id))] }),
    ]);
    if (repliesRes.ok) for (const i of (repliesRes.data as Handler<typeof reviewRepliesListMany>).items) replies.set(i.reviewId, i);
    // When the answer is unknown, hide the AI button: the safe side of a healthcare or legal restriction.
    if (restrictionsRes.ok) for (const i of (restrictionsRes.data as Handler<typeof aiVoiceRestrictions>).items) restricted.set(i.locationId, aiRestrictedFrom({ ok: true, data: i }));
  }
  const showLocation = locations > 1;

  return (
    <section aria-labelledby="week-h" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="week-h" className="font-display text-lg font-bold text-foreground">{t("title")}</h2>
        {week ? (
          <p className="text-sm text-muted-foreground">
            <span className="sr-only">{t("summary")}: </span>
            <strong className="text-foreground">{t("newReviews", { n: week.count })}</strong>
            {" · "}
            {t("replied", { n: week.replied })}
            {" · "}
            <span className={waiting > 0 ? "font-semibold text-foreground" : undefined}>{t("waiting", { n: waiting })}</span>
          </p>
        ) : null}
      </div>
      {cards.length === 0 ? (
        allClear ? null : (
        <p className="rounded-panel border border-border bg-card p-4 text-sm text-muted-foreground">{t("empty")}</p>
        )
      ) : (
        <ul className="flex flex-col gap-3">
          {cards.map((c) => (
            <FeedCard
              key={c.id}
              review={{
                id: c.id,
                rating: c.rating,
                comment: c.comment,
                reviewer: c.reviewer.isAnonymous || !c.reviewer.displayName ? t("anonymous") : c.reviewer.displayName,
                meta: [showLocation ? c.location.name : null, ageText(c.createTime, now, th)].filter(Boolean).join(" · "),
                stage: c.replyStage as "needs_reply" | "draft" | "blocked",
              }}
              reply={replies.get(c.id) ?? { revisions: [], review: { hasGoogleReply: false, openRevisionId: null, canDraft: false, canApprove: false, canDeletePublished: false } }}
              aiRestricted={restricted.get(c.location.id) ?? true}
              focus={c.id === focusId}
            />
          ))}
        </ul>
      )}
      {more || waiting > cards.length ? (
        <Link href={withWs("/reviews?replied=no", ws)} className={`${secondaryButtonClass} self-start`}>
          {t("seeAll", { n: waiting })}
        </Link>
      ) : null}
    </section>
  );
}
