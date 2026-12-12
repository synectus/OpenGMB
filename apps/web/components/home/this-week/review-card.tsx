"use client";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";
import { reviewReplies_list, reviewReplies_submit, reviews_setNoReply } from "../../../app/_generated/actions";
import { actionErrorCode } from "../../../lib/failure-labels";
import { postNow } from "../../../lib/post-now";
import { cardActions } from "../../../lib/this-week";
import { FocusTarget } from "../../focus-target";
import { ProblemNotice } from "../../problem-notice";
import { ReplyPanel, type ReplyData } from "../../reply-panel";
import { ReviewStars } from "../../review-stars";
import { buttonClass, secondaryButtonClass } from "../../ui";

export type FeedReview = {
  id: string;
  rating: number | null;
  comment: string | null;
  reviewer: string;
  /** Pre-formatted on the server: "2 h", and the location name when the feed spans several. */
  meta: string;
  stage: "needs_reply" | "draft" | "blocked";
};

type Phase = "view" | "edit" | "skipped" | "posting" | "sent";

/**
 * One review on Home that needs a reply. What each button does comes from the flags core returns for this review and
 * person (`reply.review.canDraft`, `canApprove`), never from the role. With a draft it shows the draft and Post reply;
 * with none it offers Draft with AI (not where AI replies are restricted) and Write reply, because drafting is opt-in.
 */
export function FeedCard({ review, reply, aiRestricted, focus = false }: { review: FeedReview; reply: ReplyData; aiRestricted: boolean; focus?: boolean }) {
  const t = useTranslations("home.thisWeek");
  const router = useRouter();
  const open = reply.revisions.find((r) => ["draft", "pending_approval", "approved", "blocked", "failed"].includes(r.status)) ?? null;
  const draft = open && open.status === "draft" ? open : null;
  const [phase, setPhase] = useState<Phase>(review.stage === "blocked" ? "edit" : "view");
  const [data, setData] = useState(reply);
  const [autoDraft, setAutoDraft] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  // The editor is still making or saving a draft: closing now would reload before the draft is saved and show the card without it.
  const [panelBusy, setPanelBusy] = useState(false);
  // Undo asks the server for fresh numbers; until they arrive the buttons wait, or a quick second "No reply needed" is dropped by that late refresh.
  const [refreshing, startRefresh] = useTransition();

  const current = data.revisions.find((r) => r.status === "draft") ?? draft;
  const act = cardActions({
    draft: current ? { canSubmit: current.can.submit, canEdit: current.can.edit } : null,
    canDraft: data.review.canDraft,
    canApprove: data.review.canApprove,
    aiRestricted,
  });

  async function openEditor(withAi: boolean) {
    // The editor shows what is saved now, so a draft made elsewhere since this page loaded is not overwritten.
    const r = await reviewReplies_list({ reviewId: review.id });
    if (r.ok) setData(r.data as ReplyData);
    setAutoDraft(withAi);
    setChanged(false);
    setPhase("edit");
  }

  async function closeEditor() {
    const r = await reviewReplies_list({ reviewId: review.id });
    if (r.ok) setData(r.data as ReplyData);
    setChanged(false);
    setPhase("view");
  }

  function showChanged(next: ReplyData) {
    setData(next);
    setChanged(true);
    setAutoDraft(false);
    setPhase("edit");
  }

  async function post() {
    if (!current) return;
    setBusy(true);
    setError(null);
    // One click posts what the person saw. Someone may have edited the draft since this page loaded (an edit saves in place), so
    // check first and, when it differs, show the new text in the editor instead of posting it unseen.
    const fresh = await reviewReplies_list({ reviewId: review.id });
    if (!fresh.ok) {
      // Fail closed: if we cannot tell whether the text is still what the person saw, do not post it.
      setBusy(false);
      return setError(actionErrorCode(fresh.error));
    }
    const next = fresh.data as ReplyData;
    const now = next.revisions.find((r) => r.status === "draft");
    if (!now || now.id !== current.id || now.body !== current.body) {
      setBusy(false);
      showChanged(next);
      return;
    }
    // The server checks the text again at submit (expectedBody), closing the gap between the read above and the click landing.
    const out = await postNow({ submit: () => reviewReplies_submit({ id: current.id, acknowledgeWarnings: false, approveNow: data.review.canApprove, expectedBody: current.body }) });
    setBusy(false);
    if (out.kind === "error" && out.error.code === "CONFLICT") {
      const again = await reviewReplies_list({ reviewId: review.id });
      if (again.ok) return showChanged(again.data as ReplyData);
    }
    if (out.kind === "error") return setError(actionErrorCode(out.error));
    if (out.kind === "stopped") return void openEditor(false); // a guardrail block or a warning to tick: the editor shows which
    setPhase(out.kind === "posted" ? "posting" : "sent");
    router.refresh();
  }

  async function mark(noReply: boolean) {
    setBusy(true);
    setError(null);
    const r = await reviews_setNoReply({ reviewId: review.id, noReply });
    setBusy(false);
    if (!r.ok) return setError(actionErrorCode(r.error));
    setPhase(noReply ? "skipped" : "view");
    if (!noReply) startRefresh(() => router.refresh());
  }

  if (phase === "skipped") {
    return (
      <li data-review-id={review.id} className="flex flex-wrap items-center justify-between gap-2 rounded-panel border border-border bg-card p-4 text-sm text-muted-foreground">
        <span role="status">{t("skipped")}</span>
        <button type="button" autoFocus className={secondaryButtonClass} disabled={busy} onClick={() => void mark(false)}>
          {t("undo")}
        </button>
        {error && <ProblemNotice code={error} ctx="reply" busy={busy} className="w-full" />}
      </li>
    );
  }

  return (
    <li
      data-review-id={review.id}
      aria-labelledby={`reviewer-${review.id}`}
      tabIndex={-1}
      className={`flex flex-col gap-3 rounded-panel border border-l-4 border-border bg-card p-4 shadow-card ${review.rating !== null && review.rating <= 2 ? "border-l-bad" : ""} ${focus ? "outline-2 outline-ring" : ""}`}
    >
      {focus && <FocusTarget selector={`[data-review-id="${review.id}"] textarea:not([disabled]):not([readonly])`} fallback={`[data-review-id="${review.id}"]`} />}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <span className="flex flex-wrap items-center gap-2">
          <ReviewStars rating={review.rating} />
          <span id={`reviewer-${review.id}`} className="font-medium text-foreground">{review.reviewer}</span>
        </span>
        <span className="text-xs text-muted-foreground">{review.meta}</span>
      </div>
      {review.comment ? (
        <p className="whitespace-pre-wrap text-sm text-foreground">{review.comment}</p>
      ) : (
        <p className="text-sm text-muted-foreground">{t("noText")}</p>
      )}

      {phase === "posting" && <p className="rounded-control bg-info-bg px-3 py-2 text-sm font-semibold text-info" aria-live="polite">{t("posting")}</p>}
      {phase === "sent" && <p className="rounded-control bg-info-bg px-3 py-2 text-sm font-semibold text-info" aria-live="polite">{t("sent")}</p>}

      {phase === "view" && current && (
        <div className="flex flex-col gap-1 rounded-control bg-muted p-3">
          <span className="text-xs font-semibold text-muted-foreground">{t("draft")}</span>
          <p className="whitespace-pre-wrap text-sm text-foreground">{current.body}</p>
        </div>
      )}

      {phase === "edit" && (
        <>
          {changed && <p role="status" className="rounded-control bg-warn-bg px-3 py-2 text-sm font-semibold text-warn">{t("changed")}</p>}
          <ReplyPanel
            key={`${review.id}-${autoDraft ? "ai" : "plain"}`}
            reviewId={review.id}
            googleReply={null}
            initial={data}
            autoDraft={autoDraft}
            hideAi={aiRestricted}
            saveAiDraft
            onBusy={setPanelBusy}
            onPosted={(kind) => {
              setPhase(kind === "posted" ? "posting" : "sent");
              router.refresh();
            }}
          />
          <button
            type="button"
            // aria-disabled, not disabled: the keyboard focus stays on the button, and the panel's "AI working" note says why it waits.
            aria-disabled={panelBusy}
            aria-describedby={panelBusy ? `reply-note-${review.id}` : undefined}
            className={`self-start text-sm font-semibold text-muted-foreground underline underline-offset-2 ${panelBusy ? "opacity-50" : ""}`}
            onClick={() => {
              if (!panelBusy) void closeEditor();
            }}
          >
            {t("close")}
          </button>
        </>
      )}

      {phase === "view" && (
        // OM8: on a phone the buttons stay at the bottom of the screen while the card is in view (the same bar as the profile editor's).
        <div data-card-bar className="flex flex-wrap items-center gap-2 max-sm:sticky max-sm:bottom-0 max-sm:z-10 max-sm:-mx-4 max-sm:-mb-4 max-sm:rounded-b-panel max-sm:border-t max-sm:border-border max-sm:bg-card max-sm:px-4 max-sm:py-3">
          {act.primary && (
            <button type="button" className={buttonClass} disabled={busy || refreshing} onClick={() => void post()}>
              {act.primary === "post" ? t("post") : t("sendForApproval")}
            </button>
          )}
          {act.edit && (
            <button type="button" className={secondaryButtonClass} disabled={busy || refreshing} onClick={() => void openEditor(false)}>
              {t("edit")}
            </button>
          )}
          {act.draftWithAi && (
            <button type="button" className={buttonClass} disabled={busy || refreshing} onClick={() => void openEditor(true)}>
              {t("draftWithAi")}
            </button>
          )}
          {act.write && (
            <button type="button" className={secondaryButtonClass} disabled={busy || refreshing} onClick={() => void openEditor(false)}>
              {t("write")}
            </button>
          )}
          {act.noReply && (
            <button type="button" className="inline-flex min-h-(--control-h) items-center px-3 text-sm font-semibold text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-50" disabled={busy || refreshing} onClick={() => void mark(true)}>
              {t("noReply")}
            </button>
          )}
        </div>
      )}
      {error && <ProblemNotice code={error} ctx="reply" busy={busy} />}
    </li>
  );
}
