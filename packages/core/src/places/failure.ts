import { reportProviderFailure } from "../monitoring/provider-failures";
import { googleProjectFailureKind } from "../google/error-info";

/**
 * OBS1: counts one Google Places failure on our key (0 = no answer). A 404 is "no such place", not a failure of ours.
 * `body` is Google's parsed error body: only its structured reason tokens are read (google/error-info.ts), so a documented
 * API_KEY_INVALID (HTTP 400, status INVALID_ARGUMENT), SERVICE_DISABLED or BILLING_DISABLED alerts while an ordinary 400 bad request does not
 * (a details 400 is also counted as the customer's, since the place id is caller input).
 */
export function reportPlacesFailure(operation: "places_search" | "places_details" | "places_autocomplete", status: number, body?: unknown): void {
  if (status === 404) return;
  const kind = googleProjectFailureKind(body);
  // A details 400 without a documented project reason is a bad place id: the caller's input, counted but never ours.
  const payer = !kind && status === 400 && operation === "places_details" ? "customer" : "platform";
  reportProviderFailure({ provider: "google_places", operation, status, payer, ...(kind ? { kind } : {}) });
}
