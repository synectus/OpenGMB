import { GoogleApiError, GoogleRateLimitError } from "../google/errors";

/**
 * ST1: what one attempt at a Google call says about Google. "ok": Google answered (a success, or any 4xx
 * including 429, which are about our request). "failed": a 5xx, or no answer at all (network failure, timeout).
 * null: not about Google (our own limits, writes disabled, a bug); never counted.
 */
export function googleOutcome(e: unknown | undefined): "ok" | "failed" | null {
  if (e === undefined) return "ok";
  if (e instanceof GoogleRateLimitError) return "ok";
  if (e instanceof GoogleApiError) return e.status >= 500 ? "failed" : "ok";
  // What fetch throws when nothing answers: TypeError("fetch failed") on a network failure, and
  // AbortSignal.timeout() raises a DOMException named "TimeoutError" (live-client.ts, HTTP_TIMEOUT_MS).
  // undici raises TypeError("terminated") when the socket closes in the middle of a body.
  if (e instanceof TypeError && /fetch failed|terminated/i.test(e.message)) return "failed";
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return "failed";
  return null;
}
