/** Reviews that need a person: to answer plus failed replies. The number /reviews?replied=no lists (reply-stage NEEDS_YOU_STAGES). */
export const reviewsNeedingYou = (c: { reviews: { total: number }; failed: { reply: number } }): number => c.reviews.total + c.failed.reply;
