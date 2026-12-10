/**
 * OM6: the owner's extra instructions for the AI reply drafts of one location. Our own product choice, not a Google or
 * Anthropic number: long enough for a few plain sentences ("we are a family dentist, mention our parking"), short enough
 * that it cannot crowd out the safety rules or the review in the prompt.
 */
export const AI_LOCATION_INSTRUCTIONS = {
  maxChars: 500,
} as const;
