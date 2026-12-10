// OM5: what Home's "This week" feed shows. Pure, so the choice of cards and buttons is tested without a page.

/** Cards on Home; the rest is one link away on Reviews. */
export const FEED_CAP = 5;
/** Reviews fetched to fill the cards: reviews.list also returns failed publishes, which Home counts in its own bucket. */
export const FEED_FETCH = 25;
export const WEEK_DAYS = 7;

/** A review a person still has to write or finish a reply for (reply-stage TO_ANSWER_STAGES). */
const CARD_STAGES = ["needs_reply", "draft", "blocked"] as const;

/**
 * The first FEED_CAP reviews to answer. Reviews rated 1 to `negativeMax` stars come first (they are the ones most worth an answer),
 * then the rest; each group keeps the order given (newest first). `more` is true when another waits beyond them.
 */
export function feedItems<T extends { replyStage: string; rating: number | null }>(
  items: T[],
  hasNextPage: boolean,
  negativeMax: number,
): { cards: T[]; more: boolean } {
  const answerable = items.filter((i) => (CARD_STAGES as readonly string[]).includes(i.replyStage));
  const low = (i: T) => i.rating !== null && i.rating <= negativeMax;
  const ordered = [...answerable.filter(low), ...answerable.filter((i) => !low(i))];
  return { cards: ordered.slice(0, FEED_CAP), more: ordered.length > FEED_CAP || hasNextPage };
}

/** Both fetches (all reviews to answer, and the low-rated ones alone) merged without repeats, so a low-rated review older than the newest 25 is still pinned. */
export function mergeById<T extends { id: string }>(...lists: T[][]): T[] {
  const seen = new Set<string>();
  return lists.flat().filter((i) => (seen.has(i.id) ? false : (seen.add(i.id), true)));
}

/** [from, to) of the last WEEK_DAYS days ending now, for reviews.analytics. `to` is one minute past now so a review that just arrived counts. */
export function weekRange(now: number): { from: string; to: string } {
  return { from: new Date(now - WEEK_DAYS * 86_400_000).toISOString(), to: new Date(now + 60_000).toISOString() };
}

/** An unanswered or failed AI restriction lookup hides the AI button: when unsure, restricted (the OM3 rule). */
export const aiRestrictedFrom = (lookup: { ok: true; data: { restricted: boolean } } | { ok: false }): boolean => (lookup.ok ? lookup.data.restricted : true);

/** Which buttons a card offers. All of it comes from the flags core returned for this review and person. */
export function cardActions(i: {
  draft: { canSubmit: boolean; canEdit: boolean } | null;
  canDraft: boolean;
  canApprove: boolean;
  aiRestricted: boolean;
}) {
  return {
    /** "post" posts at once; "send" sends it to an approver (this person cannot approve). */
    primary: i.draft?.canSubmit ? (i.canApprove ? ("post" as const) : ("send" as const)) : null,
    edit: !!i.draft?.canEdit,
    draftWithAi: !i.draft && i.canDraft && !i.aiRestricted,
    write: !i.draft && i.canDraft,
    noReply: i.canDraft,
  };
}
