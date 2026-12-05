import type { FailureKind } from "../monitoring/provider-failures";

/**
 * Google error `reason`s that say OUR Google Cloud project (or our API key) is the problem, whoever's data the call carried.
 * Sources (google.rpc.ErrorInfo reasons, domain googleapis.com), https://docs.cloud.google.com/php/docs/reference/common-protos/latest/Api.ErrorReason :
 *   SERVICE_DISABLED "The request is calling a disabled service for a consumer."
 *   API_KEY_INVALID "It may be in a bad format, cannot be found, or has been expired)."
 *   API_KEY_SERVICE_BLOCKED (the key's API restrictions deny the request), CONSUMER_SUSPENDED (suspended for Terms of Service violations)
 *   BILLING_DISABLED "The request whose associated billing account is disabled."
 *   RESOURCE_QUOTA_EXCEEDED "there is not enough resource quota for the consumer."
 * Legacy (errors[].reason) names: keyInvalid (400, https://docs.cloud.google.com/resource-manager/docs/core_errors),
 * dailyLimitExceeded (403, "This error occurs when your project reaches its API limit.",
 * https://developers.google.com/workspace/gmail/api/guides/handle-errors), accessNotConfigured (API not enabled in the project).
 * SERVICE_DISABLED example: 403 PERMISSION_DENIED with reason SERVICE_DISABLED, domain googleapis.com
 * (https://developers.google.com/data-manager/api/devguides/concepts/understand-errors).
 * Per-minute RATE_LIMIT_EXCEEDED / 429 RESOURCE_EXHAUSTED is deliberately NOT here: it cannot be told from a transient burst by reason.
 * A per-connection 401/invalid_grant/ACCESS_TOKEN_EXPIRED is the customer's and is not here either.
 */
const AUTH_REASONS = new Set(["API_KEY_INVALID", "API_KEY_SERVICE_BLOCKED", "SERVICE_DISABLED", "CONSUMER_SUSPENDED", "keyInvalid", "accessNotConfigured"]);
const BILLING_REASONS = new Set(["BILLING_DISABLED", "RESOURCE_QUOTA_EXCEEDED", "dailyLimitExceeded"]);

/**
 * Reads ONLY the structured reason tokens of a Google error body (error.details[].reason and error.errors[].reason) and returns the
 * project-level failure kind they name, or null (an ordinary bad request, a per-connection failure, an unknown body). Reasons are
 * compared against the fixed lists above; no message or other body text is read, returned or forwarded.
 */
export function googleProjectFailureKind(body: unknown): Extract<FailureKind, "auth" | "billing"> | null {
  const err = (body as { error?: { details?: unknown; errors?: unknown } } | null)?.error;
  if (!err || typeof err !== "object") return null;
  const reasons: unknown[] = [];
  for (const list of [err.details, err.errors]) {
    if (Array.isArray(list)) for (const d of list) reasons.push((d as { reason?: unknown } | null)?.reason);
  }
  if (reasons.some((r) => typeof r === "string" && BILLING_REASONS.has(r))) return "billing";
  if (reasons.some((r) => typeof r === "string" && AUTH_REASONS.has(r))) return "auth";
  return null;
}
