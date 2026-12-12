/**
 * Review sync polling. Our own choice, not a Google number: every 2 hours (at :15, off the :00 and
 * :30 marks the other schedules use). Each run costs about 1 to 2 Google requests per location
 * (review list pages of 50), well inside the 300/min quota. Pub/Sub push is the faster path once set up.
 */
export const REVIEWS_CONFIG = {
  syncCron: "15 */2 * * *",
  /** The hours between two scheduled syncs (the "every 2 hours" in syncCron). The FX11 backoff and its test derive from it, so change both together. */
  syncIntervalHours: 2,
  /**
   * FX11: while Google keeps answering "not found" for a location (the FB1 streak: 3 newest settled review syncs all
   * not found, the first at least 6 hours ago), its scheduled review sync runs at most once per this many hours and the
   * customer media scan (same account-scoped Google path) skips it. Location-only reads (profile snapshot, performance) keep running. Our own choice, not a Google number: a deleted or merged listing stays
   * gone, so polling it 12 times a day only fills System health with failures and spends quota; about once a day still notices
   * if Google finds it again. It must stay below ACCOUNT_BREAKS.recentFailureHours minus TWO syncIntervalHours (one schedule tick can be missed: the worker
   * was down at :15 and pg-boss skips it) minus the slowest normal sync's delay (GOOGLE_RETRY stagger plus rate-limit deferrals): otherwise the newest not-found failure ages past FB1's "recent" window between probes and the sweep would
   * dismiss a held break email for a location that is still gone. A test asserts the inequality. A manual "Sync now" is never held back, and any successful sync ends the backoff at once.
   */
  notFoundBackoffHours: 18,
  /**
   * Most rows one reviews.export returns (the result carries a truncated flag past it). Our own choice,
   * not a Google number: the CSV is built in memory and returned as one string, and 10,000 reviews is
   * a few MB, comfortably more than one workspace needs in one file. Narrow the filters to go further.
   */
  exportMaxRows: 10_000,
  /**
   * FX16: the most reviews one review sync re-checks with reviews.get after a complete list no longer shows them (each is marked gone
   * only when Google answers not found for it). Our own choice, not a Google number: Google documents that pages after the first can
   * occasionally miss reviews, so a missing review is only a suspect; the cap bounds the Google calls (one each) and the number of
   * reviews one bad list could ever hide per run. The rest are suspects again at the next sync. A reply publish re-checks exactly one review.
   */
  goneRecheckPerSync: 10,
  /** FX16: a review is asked of Google (reviews.get) at most once per this many days by the sync, so the same few suspects cannot use the cap every time. Our own choice. */
  goneRecheckDays: 7,
} as const;
