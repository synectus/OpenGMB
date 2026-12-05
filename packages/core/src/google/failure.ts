import {
  GoogleApiError,
  GoogleOrgLimitError,
  GoogleRateLimitError,
  GoogleRetriesExhaustedError,
  GoogleTokenRefreshError,
} from "./errors";
import type { ProviderFailure } from "../monitoring/provider-failures";
import { googleProjectFailureKind } from "./error-info";

/** OAuth codes that mean OUR client (id or secret) is wrong or gone; any other code (invalid_grant) is the customer's refresh token. */
const OUR_CLIENT_CODES = new Set(["invalid_client", "deleted_client", "unauthorized_client"]);

/**
 * OBS1: what a final Google failure means for the provider-failure counter, or null when it is not Google's doing
 * (our own limits, our own bugs). Platform + auth/billing (alerts): our OAuth client refused, or the error's documented ErrorInfo
 * reason says our Google Cloud project is the problem (API not enabled, key invalid, billing disabled, project quota used up: see
 * error-info.ts). Per-connection 401/403 and other 4xx are the customer's connection (counted, never alerted); 5xx, exhausted
 * 429 retries and no answer are platform (counted, not alerted).
 * Reads only the error class, status, the OAuth code and the structured reason tokens: never a message or body text.
 * `tokenOperation` names the token-endpoint call ("token_refresh" by default, "token_exchange" for the sign-in code exchange).
 */
export function googleFailure(e: unknown, tokenOperation: "token_refresh" | "token_exchange" = "token_refresh"): ProviderFailure | null {
  if (e instanceof GoogleTokenRefreshError) {
    const code = (e.body as { error?: unknown } | null)?.error;
    const ours = typeof code === "string" && OUR_CLIENT_CODES.has(code);
    // Google's own 5xx or no answer at the token endpoint is Google's outage, not a customer's refresh token (counted, never auth).
    const outage = e.status === 0 || e.status >= 500;
    return { provider: "google", operation: tokenOperation, status: e.status, payer: ours || outage ? "platform" : "customer", ...(ours ? { kind: "auth" as const } : {}) };
  }
  if (e instanceof GoogleApiError) {
    const project = googleProjectFailureKind(e.body);
    if (project) return { provider: "google", operation: "api", status: e.status, payer: "platform", kind: project };
    return { provider: "google", operation: "api", status: e.status, payer: e.status >= 500 ? "platform" : "customer" };
  }
  if (e instanceof GoogleRetriesExhaustedError || e instanceof GoogleRateLimitError) {
    return { provider: "google", operation: "api", status: 429, payer: "platform" };
  }
  if (e instanceof GoogleOrgLimitError) return null;
  // What fetch throws when nothing answers (same tests as status-history/google-outcome.ts).
  if (e instanceof TypeError && /fetch failed|terminated/i.test(e.message)) return { provider: "google", operation: "api", status: 0, payer: "platform" };
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return { provider: "google", operation: "api", status: 0, payer: "platform" };
  return null;
}
