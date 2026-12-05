// OM1: one click posts a reply. Approving posts it, so a person who may approve submits with approveNow: core
// submits and approves in one transaction and asks nobody else to approve it (no "awaiting your approval"
// email or push). Shared by the reply panel and (later) the home feed. The call is passed in so this file
// stays free of the generated action client and can be tested alone.

type Failure = { code: string; message: string };
type CallResult = { ok: true; data: unknown } | { ok: false; error: Failure };
type SubmitData = {
  outcome: "blocked" | "needs_acknowledgement" | "pending_approval" | "approved";
};

export type PostNowOutcome =
  /** Approved: queued to Google (by this click or by the workspace's automatic replies). */
  | { kind: "posted"; submit: SubmitData }
  /** Stopped before anything was approved: a guardrail block, or warnings that need a tick. Show the panel's own state. */
  | { kind: "stopped"; submit: SubmitData }
  /** Submitted but waiting for an approver (this person's role could not approve). */
  | { kind: "waiting"; submit: SubmitData }
  | { kind: "error"; error: Failure };

export async function postNow(p: { submit: () => Promise<CallResult> }): Promise<PostNowOutcome> {
  const s = await p.submit();
  if (!s.ok) return { kind: "error", error: s.error };
  const submit = s.data as SubmitData;
  if (submit.outcome === "approved") return { kind: "posted", submit };
  if (submit.outcome === "pending_approval") return { kind: "waiting", submit };
  return { kind: "stopped", submit };
}
