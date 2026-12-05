/** FB1 break emails. Our own choices, not external facts: tune here. */
export const ACCOUNT_BREAKS = {
  /**
   * The hold rule: if more than this many DIFFERENT accounts were emailed, or have an unreleased held row, within the last
   * `holdWindowHours`, together with the accounts that have a new break in this sweep, every new break of this sweep is held
   * instead of sent. Many customers breaking at once usually means a platform problem, not many customers. One agency with
   * many broken locations counts once.
   */
  maxOrgsPerDay: 5,
  holdWindowHours: 24,
  /** A subject (same kind and connection or location) emailed within this many days is not emailed again for a new episode. */
  cooldownDays: 7,
  /** Sweeps that may try an episode nobody was delivered; after the last one the row is `failed`. */
  maxAttempts: 3,
  /** Not-found streaks only count while the newest not-found failure is at most this old (an old stale episode is never emailed). */
  recentFailureHours: 24,
  /** Access lost longer ago than this when the connection first qualifies is recorded `skipped_stale`, not emailed with an old date. */
  staleAccessLostDays: 7,
} as const;
