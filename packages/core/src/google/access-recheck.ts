/**
 * FX6: one `invalid_grant` flips `access_lost_at` and stops every scheduled job for that connection (`googleAccessKept`), and
 * a connection nobody uses never refreshes again, so a FALSE flag could never clear on its own. Before another organization
 * is allowed to treat that flag as proof the location is abandoned, we try ONE refresh with the stored token. If Google accepts
 * it, the flag clears and the location is not stale. At most one definitive try per connection per hour (per process), so a taker
 * retrying an import cannot hammer Google.
 */
import type { Db } from "@opengmb/db";
import { clearGoogleAccessLost } from "./access-lost";
import { createAccessTokenProvider, errorCode } from "./access-token";

export const ACCESS_RECHECK_MIN_INTERVAL_MS = 60 * 60 * 1000;
const lastTried = new Map<string, { at: number; result: AccessRecheck }>();

/** Test hook: forget the once-an-hour memory. */
export function resetAccessRecheckMemory() {
  lastTried.clear();
}

type Conn = { id: string; refreshTokenEnc: string };

/**
 * - `restored`: Google accepted the token; the flag is cleared.
 * - `lost`: Google answered `invalid_grant`, the one definitive "this token is dead" (or mock mode, where there is nothing to refresh): the flag stands and counts as proof.
 * - `unknown`: anything else (timeout, network, 5xx, rate limit, an unexpected answer), That proves nothing, so the caller must NOT treat the connection as stale: an outage at Google can never
 *   enable a takeover. A try that ended `unknown` is not remembered, so the next import may try again.
 */
export type AccessRecheck = "restored" | "lost" | "unknown";

/** Never throws. */
export async function recheckGoogleAccess(
  db: Db,
  conn: Conn,
  opts: { now?: number; exchange?: (c: Conn) => Promise<unknown> } = {},
): Promise<AccessRecheck> {
  const now = opts.now ?? Date.now();
  const prev = lastTried.get(conn.id);
  // Within the hour the earlier definitive answer stands (a dead token stays dead; no second call to Google).
  if (prev !== undefined && now - prev.at < ACCESS_RECHECK_MIN_INTERVAL_MS) return prev.result;
  // Mock mode has no tokens to refresh; only a test's own exchange may run there.
  const live = process.env.GOOGLE_BUSINESS_API_MODE?.trim() === "live";
  if (!opts.exchange && !live) return "lost"; // nothing to refresh against: the flag stands
  try {
    await (opts.exchange ?? ((c: Conn) => createAccessTokenProvider(c)()))(conn);
  } catch (e) {
    if (errorCode(e) !== "invalid_grant") return "unknown"; // not recorded: a later import may try again
    lastTried.set(conn.id, { at: now, result: "lost" });
    return "lost";
  }
  lastTried.set(conn.id, { at: now, result: "restored" });
  await clearGoogleAccessLost(db, conn.id);
  return "restored";
}
