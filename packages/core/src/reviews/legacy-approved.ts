import { reasoningLeak } from "../ai/clean-output";

/**
 * OM1: replies approved before approving posted ("approved" with no publish request) are never posted
 * without a person's click. "Post all" skips the ones that should not go out as they are:
 *   notes            the text still holds an AI's notes or reasoning (`reasoningLeak`, FX5). Replies written before
 *                    FX5 carry no stored check, so this reads the text itself.
 *   already_replied  the review already has a reply on Google, which posting would replace.
 * A skipped row stays in the list for a person to Post or Send back one by one.
 */
export type LegacySkip = "notes" | "already_replied";

export function legacyReplySkip(i: { body: string; googleReply: string | null }): LegacySkip | null {
  if (reasoningLeak(i.body)) return "notes";
  if (i.googleReply !== null) return "already_replied";
  return null;
}
