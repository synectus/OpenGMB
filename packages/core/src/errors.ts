export type CoreErrorCode =
  | "UNAUTHENTICATED"
  | "MFA_REQUIRED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "INVALID_INPUT"
  | "CONFLICT"
  | "NOT_CONFIGURED"
  | "RATE_LIMITED";

/**
 * OBS2: stable machine reasons for a refusal, sent next to the real message. snake_case, no data.
 * A surface mapping messages for people (OM2's problem map) may read `reason`; adding a value is safe, renaming one is not.
 */
export type ErrorReason =
  | "no_membership"
  | "org_suspended"
  | "missing_permission"
  | "outside_workspace_scope"
  | "read_only_view"
  | "token_read_only"
  | "token_role_limited"
  | "token_needs_person"
  | "person_must_approve"
  | "platform_admin_only"
  | "plan_required"
  | "ai_budget_exceeded"
  | "not_own_resource"
  | "role_not_allowed"
  | "ai_provider_error"
  | "healthcare_locked"
  | "not_found_in_workspace"
  | "review_gone";

/** `permission` is a permission name such as `review:approve`; `resource` is an entity type such as `location`. */
export type ErrorDetail = { reason?: ErrorReason; permission?: string; resource?: string };

/** Base of every typed error thrown by packages/core. Surfaces map `code` to their own transport. */
export class CoreError extends Error {
  /** An `ErrorReason` when set through `detail`. Typed as string because a subclass (GoogleOAuthError) keeps its own `reason` here. */
  readonly reason?: string;
  readonly permission?: string;
  readonly resource?: string;
  constructor(
    public readonly code: CoreErrorCode,
    message?: string,
    detail?: ErrorDetail,
  ) {
    super(message ?? code);
    this.name = "CoreError";
    if (detail?.reason) this.reason = detail.reason;
    if (detail?.permission) this.permission = detail.permission;
    if (detail?.resource) this.resource = detail.resource;
  }
}

/**
 * FX12: where an error happened, for the error tracker and the System health page. Ids, names and the call's input are kept as they are
 * (owner decision, 2026-11-27); only credentials are removed, by the one scrubber in monitoring/credential-scrub.ts.
 */
export type ErrorContext = {
  action?: string;
  surface?: string;
  orgId?: string;
  userId?: string;
  userEmail?: string;
  orgName?: string;
  workspaceId?: string;
  locationId?: string;
  /** The concrete request URL with its query string, and the HTTP method. */
  url?: string;
  method?: string;
  /** The action's raw input. */
  input?: unknown;
};

/**
 * Records where `e` was thrown. The first annotation of a field wins, so the innermost layer is not overwritten by an outer one. Never throws.
 * `input` is kept as a NON-enumerable property of `obs`: it is read only when the error is reported (and scrubbed then), costs nothing for
 * the many errors that are never reported, and does not show when the error is logged with console.error.
 */
export function annotateError(e: unknown, ctx: ErrorContext): void {
  if (!e || typeof e !== "object") return;
  try {
    const holder = e as { obs?: ErrorContext };
    const { input, ...rest } = ctx;
    const earlier = holder.obs;
    const obs: ErrorContext = { ...rest, ...earlier };
    const keep = earlier && "input" in earlier ? earlier.input : input;
    if (keep !== undefined) Object.defineProperty(obs, "input", { value: keep, enumerable: false, configurable: true, writable: true });
    holder.obs = obs;
  } catch {
    // a frozen error cannot be annotated; the event simply carries fewer tags
  }
}
