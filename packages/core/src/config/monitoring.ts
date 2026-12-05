/**
 * H2 monitoring settings. All of these are our own choices, not Google numbers, so there is no
 * source URL: change them here. ALERT_EMAIL (read at send time) is where alert mail goes.
 */
export const MONITORING = {
  /** At most one alert email per distinct error in this window, so an error loop cannot flood the inbox. */
  alertWindowMs: 60 * 60 * 1000,
  /** How often the worker writes its heartbeat and looks for jobs that failed for good. */
  workerTickMs: 60_000,
  /** A heartbeat older than this means the worker is down. Five missed ticks. */
  workerStaleMs: 5 * 60_000,
  /** How often the web server checks the heartbeat. */
  webCheckMs: 60_000,
  /** Distinct errors kept on the System health page. */
  recentErrorsShown: 20,
  /** Days of Google call counts shown. */
  googleUsageDays: 14,
} as const;

/** The address alert mail goes to, or null when none is set (alerts are then only logged). */
export function alertEmail(env: Record<string, string | undefined> = process.env): string | null {
  return env.ALERT_EMAIL?.trim() || null;
}

/** Provider-failure counting (OBS1). Our own choices, no source URL: change them here. */
export const PROVIDER_FAILURES = {
  /** Platform auth/billing failures send at most one alert per kind string in this window. */
  alertWindow: "utc_hour",
  /** Item lines shown in the daily summary section. */
  dailyLinesShown: 8,
} as const;

/**
 * Daily AI health check (OBS1): one tiny real call proves the Anthropic key still works. Our own choices, no source URL.
 * 02:45 UTC so the result is in the 03:30 UTC daily admin summary.
 */
export const AI_HEALTH = { cron: "45 2 * * *", maxTokens: 8 } as const;
