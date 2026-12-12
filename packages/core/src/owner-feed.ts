// OM5/OM8: which reviews Home's "This week" feed shows, and the links that open one. Dependency-free on purpose: the web
// imports it as "@opengmb/core/owner-feed" from client components, and the worker digest from Node.

/** Cards on Home; the rest is one link away on Reviews. */
export const FEED_CAP = 5;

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

/**
 * Where an email or push for one review points. The target travels in the query (a #hash does not survive a sign-in redirect).
 * Home's card when the feed shows the review; Reviews with it selected otherwise. Home itself falls back to the second form when
 * the card is not there any more.
 */
export const reviewDeepLink = (reviewId: string, onFeed: boolean): string =>
  `${onFeed ? "/" : "/reviews"}?review=${encodeURIComponent(reviewId)}&focus=reply`;

const PARSER_ORIGIN = "http://next.invalid";
const ENCODED_SEPARATOR = /%(?:2f|5c)/i;
const DOT_SEGMENT = /^(?:\.|\.\.|%2e|\.%2e|%2e\.|%2e%2e)$/i;

/**
 * A place to return to after sign-in: Home or Reviews on this site, with their query, nothing else. Anything that could leave the
 * site (another origin, a protocol-relative URL, a backslash, an encoded slash), climb out of the path (a `..` segment), carry a control
 * character, or lead somewhere that is not Home or Reviews (sign-in itself, /api, /oauth) is "/". Stricter than better-auth's
 * isSafeRelativeURL on purpose, so everything returned here is also accepted as a Google or magic-link callbackURL.
 * Owner pages beyond these two are added here only when a deep link needs them.
 */
export function safeNextPath(next: string | null | undefined): string {
  if (typeof next !== "string" || next.length > 2048 || !/^\/(?![/\\])/.test(next)) return "/";
  if (next.includes("\\") || /[\p{Cc}]/u.test(next)) return "/";
  const pathEnd = next.search(/[?#]/);
  const rawPath = pathEnd === -1 ? next : next.slice(0, pathEnd);
  if (ENCODED_SEPARATOR.test(rawPath) || rawPath.split("/").some((seg) => DOT_SEGMENT.test(seg))) return "/";
  let u: URL;
  try {
    u = new URL(next, PARSER_ORIGIN);
  } catch {
    return "/";
  }
  if (u.origin !== PARSER_ORIGIN) return "/";
  const ok = u.pathname === "/" || u.pathname === "/reviews";
  return ok ? `${u.pathname}${u.search}` : "/";
}

/** The sign-in address that brings a signed-out visitor back to `pathAndQuery` afterwards. Plain "/sign-in" when there is nowhere special to return to. */
export function signInUrlFor(pathAndQuery: string): string {
  const back = safeNextPath(pathAndQuery);
  return back === "/" ? "/sign-in" : `/sign-in?next=${encodeURIComponent(back)}`;
}
