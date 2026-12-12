import { aiBlockText } from "../messages/ai-block-text";
import problems from "../messages/pages/problems";
import { guardrailLabel } from "./labels";

/**
 * The plain-English problem map (OM2). Every failure code a job stores or a sync reports maps to one
 * sentence (`messages/pages/problems.ts`, en/hi/es) and at most one fix button. `failureProblem` is
 * the map; `failureLabel` is its English sentence for the server-side callers that build strings.
 */
export type FixKind = "retry" | "reconnect_google" | "relink_location" | "open_locations" | "remove_from_queue" | "open_billing" | "contact_support" | "edit";

/** Where the fix button of these kinds goes. `retry`, `remove_from_queue` and `edit` are done on the page that shows the problem, so they have no link. */
export const FIX_HREF: Partial<Record<FixKind, string>> = {
  reconnect_google: "/settings/google",
  relink_location: "/locations/import",
  open_locations: "/locations",
  open_billing: "/settings/billing",
  contact_support: "/help",
};

/** The message key of each fix kind in `problems.fix`. */
export const FIX_MESSAGE: Record<FixKind, string> = {
  retry: "retry",
  reconnect_google: "reconnectGoogle",
  relink_location: "relinkLocation",
  open_locations: "openLocations",
  remove_from_queue: "removeFromQueue",
  open_billing: "openBilling",
  contact_support: "contactSupport",
  edit: "edit",
};

/** What a person needs to press a fix button that leads to an admin page; without it they get "Ask your account owner" text and no button. */
export type FixPermission = "google:manage" | "location:manage" | "billing:manage";
export const FIX_PERMISSION: Partial<Record<FixKind, FixPermission>> = {
  reconnect_google: "google:manage",
  relink_location: "location:manage",
  open_billing: "billing:manage",
};
export const FIX_PERMISSIONS: readonly FixPermission[] = ["google:manage", "location:manage", "billing:manage"];
/** True when the viewer (granted: the FIX_PERMISSIONS they hold) may use `fix`; fixes without a permission are open to everyone. */
export const fixAllowed = (fix: FixKind, granted: readonly string[]): boolean => {
  const need = FIX_PERMISSION[fix];
  return need === undefined || granted.includes(need);
};

/** A fix that is a link to another page (including Contact support): the problem is mended elsewhere, so the card also offers "Try again" for afterwards. */
export const isLinkFix = (fix: FixKind | null): boolean => fix !== null && FIX_HREF[fix] !== undefined;

/** Where a code was seen. Only Google's 404 reads differently: a deleted review for a reply, a missing profile or post elsewhere. */
export type ProblemContext = "reply" | "post" | "sync";

export type Problem = {
  /** `problems.codes.<key>`, or `common.aiBlock.<key>` when `ai` is true. */
  key: string;
  ai: boolean;
  rules: string | null;
  /** The problem behind a `delete_failed:` or `attributes_failed:` prefix. */
  inner: Problem | null;
  fix: FixKind | null;
  /** The stored code when no sentence is known: shown behind "Details", never as the sentence. */
  unknownCode: string | null;
};

type Row = { key: string; fix: FixKind | null };
const row = (key: string, fix: FixKind | null): Row => ({ key, fix });

const CODES: Record<string, Row> = {
  google_writes_disabled: row("googleWritesDisabled", "contact_support"),
  location_inactive: row("locationInactive", "open_locations"),
  location_not_linked_to_google: row("notLinked", "relink_location"),
  connection_removed: row("connectionRemoved", "reconnect_google"),
  conflict: row("changedOnGoogle", "retry"),
  warnings_require_acknowledgement: row("needsOk", "retry"),
  publish_lost: row("notConfirmed", "retry"),
  unexpected_error: row("somethingWrong", "retry"),
  google_rate_limited: row("rateLimited", "retry"),
  review_missing: row("reviewMissing", "remove_from_queue"),
  // FX16: Google confirmed the review itself is gone; the revision is closed, so there is nothing to retry or remove.
  review_gone: row("reviewRemoved", null),
  google_access_lost: row("accessLost", "reconnect_google"),
  google_location_not_found: row("profileNotFound", "relink_location"),
  google_fetch_failed: row("fetchFailed", "retry"),
  invalid_payload: row("badPayload", "retry"),
  upload_expired: row("uploadExpired", "retry"),
  cancelled: row("cancelled", null),
  stale: row("stale", "retry"),
  // Core's own error codes (packages/core/src/errors.ts) when an action is refused, so no screen shows "CODE: message".
  UNAUTHENTICATED: row("actionUnauthenticated", null),
  MFA_REQUIRED: row("actionMfaRequired", null),
  FORBIDDEN: row("actionForbidden", null),
  NOT_FOUND: row("actionNotFound", "retry"),
  INVALID_INPUT: row("actionInvalidInput", null),
  CONFLICT: row("actionConflict", "retry"),
  NOT_CONFIGURED: row("actionNotConfigured", "contact_support"),
  RATE_LIMITED: row("actionRateLimited", "retry"),
  // Sending a failed reply back was refused because Google may already have it (reviewReplies.reject, CONFLICT).
  send_back_unconfirmed: row("sendBackUnconfirmed", "retry"),
  // reviewReplies.publish / reject refused because a publish is already queued or running (see actionErrorCode).
  already_posting: row("alreadyPosting", null),
};

/** The `AI.*` rule ids of a draft the AI itself failed to give (core ai/clean-output.ts AI_BLOCKS); the sentence is common.aiBlock. */
const AI_CODES: Record<string, { key: keyof typeof aiBlockText.en; fix: FixKind }> = {
  "AI.notes": { key: "notes", fix: "retry" },
  "AI.out_of_room": { key: "outOfRoom", fix: "retry" },
  "AI.declined": { key: "declined", fix: "edit" },
  "AI.stopped": { key: "stopped", fix: "retry" },
  "AI.budget": { key: "monthlyLimit", fix: "contact_support" },
  "AI.credit": { key: "credit", fix: "open_billing" },
};

/** Every code with its own entry, for the sweep test. The `google_http_<status>` family is covered by `googleHttpProblem`. */
export const KNOWN_CODES: readonly string[] = [...Object.keys(CODES), ...Object.keys(AI_CODES)];
/** `<prefix>:<rest>` codes: the prefix is the code, the rest is a detail. */
export const KNOWN_PREFIXES: readonly string[] = ["guardrail_blocked", "delete_failed", "attributes_failed"];

function googleHttpProblem(status: number, ctx: ProblemContext | undefined): Row {
  if (status === 404) return ctx === "reply" ? row("reviewGone", "remove_from_queue") : row("googleNotFound", "relink_location");
  if (status === 429) return CODES.google_rate_limited!;
  if (status === 400) return row("googleRefusedText", "edit");
  if (status === 401) return row("googleNoAccess", "reconnect_google");
  if (status === 403) return row("googleNotAllowed", "reconnect_google");
  if (status === 409) return row("googleChanged", "retry");
  if (status >= 500) return row("googleDown", "retry");
  return row("googleOther", "contact_support");
}

const plain = (r: Row): Problem => ({ key: r.key, ai: false, rules: null, inner: null, fix: r.fix, unknownCode: null });

/** The sentence and fix for a stored failure code. Never returns the raw code as the sentence. */
export function failureProblem(code: string, ctx?: ProblemContext): Problem {
  const exact = CODES[code];
  if (exact) return plain(exact);
  const ai = AI_CODES[code];
  if (ai) return { key: ai.key, ai: true, rules: null, inner: null, fix: ai.fix, unknownCode: null };
  const http = /^google_http_(\d{3})$/.exec(code);
  if (http) return plain(googleHttpProblem(Number(http[1]), ctx));
  const sep = code.indexOf(":");
  if (sep > 0) {
    const prefix = code.slice(0, sep);
    const rest = code.slice(sep + 1);
    if (prefix === "guardrail_blocked") {
      const ids = rest.split(",").filter(Boolean);
      const aiId = ids.find((id) => id in AI_CODES);
      if (aiId) return failureProblem(aiId, ctx);
      return { key: "guardrail", ai: false, rules: ids.map((id) => guardrailLabel(id)).join("; "), inner: null, fix: "edit", unknownCode: null };
    }
    if (prefix === "delete_failed" || prefix === "attributes_failed") {
      const inner = failureProblem(rest, ctx);
      return { key: prefix === "delete_failed" ? "deleteFailed" : "attributesFailed", ai: false, rules: null, inner, fix: inner.fix, unknownCode: inner.unknownCode };
    }
  }
  return { key: "unknown", ai: false, rules: null, inner: null, fix: "contact_support", unknownCode: code };
}

/** The code to show for a refused action: CONFLICT "already being posted" has its own sentence, any other error keeps its code. */
export const actionErrorCode = (e: { code: string; message: string }): string =>
  e.code === "CONFLICT" && /already being posted/i.test(e.message)
    ? "already_posting"
    : e.code === "CONFLICT" && /removed from Google/i.test(e.message)
      ? "review_gone" // FX16
      : e.code;

/** Core's own action error codes: their own message is more exact than the generic sentence, so lists that have one keep it. */
export const isActionCode = (code: string): boolean => /^[A-Z_]+$/.test(code) && code in CODES;

export function isKnownFailure(code: string): boolean {
  return failureProblem(code).unknownCode === null;
}

/** Fills `{name}` in a message; the ICU messages here only use plain arguments. */
const fill = (text: string, params: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, k: string) => params[k] ?? "");

/** The sentence for `p`, with `lookup` turning a message key into text (next-intl in components, English in `failureLabel`). */
export function problemText(p: Problem, lookup: (p: Problem, params: Record<string, string>) => string): string {
  const params: Record<string, string> = {};
  if (p.rules !== null) params.rules = p.rules;
  if (p.inner) params.reason = problemText(p.inner, lookup);
  return lookup(p, params);
}

const englishLookup = (p: Problem, params: Record<string, string>) =>
  p.ai
    ? aiBlockText.en[p.key as keyof typeof aiBlockText.en]
    : fill((problems.en.codes as Record<string, string>)[p.key]!, params);

/** English text of every sentence the map can produce (the sweep test checks it for leaked codes). */
export function failureSentence(code: string, ctx?: ProblemContext): string {
  return problemText(failureProblem(code, ctx), englishLookup);
}

/**
 * The sentence for a stored code, never the bare code: a code the map does not know reads
 * "Something went wrong (ref <code>)". Callers that must tell known from unknown use `isKnownFailure`.
 */
export function failureLabel(code: string, ctx?: ProblemContext): string {
  const s = failureSentence(code, ctx);
  return isKnownFailure(code) ? s : `${s.replace(/\.$/, "")} (ref ${code})`;
}

/** A sentence ends in one full stop; callers that add their own punctuation call this instead of appending ".". */
export const endSentence = (s: string) => (s.endsWith(".") ? s : `${s}.`);
