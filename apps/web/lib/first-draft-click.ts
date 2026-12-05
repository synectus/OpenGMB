import { aiBlockKey } from "./labels";

type Click = { ok: true; data: unknown } | { ok: false; error: { message: string } };

/**
 * What the Home first-draft button does with the answer of onboarding.firstDraft. The button is always released (pending
 * false). A failed call shows its message; an AI failure (the free draft was given back) shows the localized aiBlock line, so
 * the owner can click again. A drafted or guardrail-blocked outcome shows nothing here: the refreshed card says it.
 */
export function firstDraftClickResult(r: Click): { message: string | null; aiKey: ReturnType<typeof aiBlockKey>; pending: false } {
  if (!r.ok) return { message: r.error.message, aiKey: null, pending: false };
  return { message: null, aiKey: aiBlockKey((r.data as { blockedRuleIds?: string[] }).blockedRuleIds ?? []), pending: false };
}

export type FirstDraftState = { used: boolean; reviewId: string | null; replyStatus: string | null; aiReady: boolean; everDrafted: boolean };

/**
 * Which Home card the free first draft shows. FX10: the offer ("Draft a reply to my newest review") and the
 * "no review yet" hint are only for an organization that has never had a reply or an AI draft; one that has
 * (everDrafted) sees neither, whether or not the free draft itself was used.
 */
export function firstDraftCard(
  s: FirstDraftState,
  canDraft: boolean,
  hasLocations: boolean,
): "ready" | "blocked" | "offer" | "none" | null {
  if (s.used && s.reviewId && s.replyStatus === "draft") return "ready";
  if (s.used && s.reviewId && s.replyStatus === null) return "blocked";
  if (s.used || s.everDrafted || !canDraft) return null;
  if (s.reviewId && s.aiReady) return "offer";
  if (!s.reviewId && hasLocations) return "none";
  return null;
}
