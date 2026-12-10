"use client";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { reviewReplies_list, reviewReplies_submit, reviews_setNoReply } from "../../../app/_generated/actions";
import { actionErrorCode } from "../../../lib/failure-labels";
import { postNow } from "../../../lib/post-now";
import { cardActions } from "../../../lib/this-week";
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
export function FeedCard({ review, reply, aiRestricted }: { review: FeedReview; reply: ReplyData; aiRestricted: boolean }) {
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
    if (!noReply) router.refresh();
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
      className={`flex flex-col gap-3 rounded-panel border border-l-4 border-border bg-card p-4 shadow-card ${review.rating !== null && review.rating <= 2 ? "border-l-bad" : ""}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <span className="flex flex-wrap items-center gap-2">
          <ReviewStars rating={review.rating} />
          <span className="font-medium text-foreground">{review.reviewer}</span>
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
            onPosted={(kind) => {
              setPhase(kind === "posted" ? "posting" : "sent");
              router.refresh();
            }}
          />
          <button type="button" className="self-start text-sm font-semibold text-muted-foreground underline underline-offset-2" onClick={() => void closeEditor()}>
            {t("close")}
          </button>
        </>
      )}

      {phase === "view" && (
        <div className="flex flex-wrap items-center gap-2">
          {act.primary && (
            <button type="button" className={buttonClass} disabled={busy} onClick={() => void post()}>
              {act.primary === "post" ? t("post") : t("sendForApproval")}
            </button>
          )}
          {act.edit && (
            <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => void openEditor(false)}>
              {t("edit")}
            </button>
          )}
          {act.draftWithAi && (
            <button type="button" className={buttonClass} disabled={busy} onClick={() => void openEditor(true)}>
              {t("draftWithAi")}
            </button>
          )}
          {act.write && (
            <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => void openEditor(false)}>
              {t("write")}
            </button>
          )}
          {act.noReply && (
            <button type="button" className="inline-flex min-h-(--control-h) items-center px-3 text-sm font-semibold text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-50" disabled={busy} onClick={() => void mark(true)}>
              {t("noReply")}
            </button>
          )}
        </div>
      )}
      {error && <ProblemNotice code={error} ctx="reply" busy={busy} />}
    </li>
  );
}
