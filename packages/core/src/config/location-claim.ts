/**
 * FX6: when may a Google location that is active in one OpenGMB account be claimed by another account whose owner
 * manages it on Google? Our own choice, not an external fact: tune here.
 */
export const LOCATION_CLAIM = {
  /**
   * A copy counts as stale only after its Google connection has been gone (the connection was removed and the location
   * not linked again) or Google access has been reported lost (`invalid_grant`) for at least this many days. A shorter
   * gap is a reconnect in progress or a single bad refresh, and the account that holds the location must be able to fix
   * it without anyone else taking the location from under it. A deleted account is stale at once; a suspended one never
   * is (support lifts suspensions).
   */
  staleAfterDays: 7,
} as const;
