"use client";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { onboarding_firstDraft, onboarding_get, reviewReplies_list, reviewReplies_submit, reviewReplies_updateDraft, reviews_get } from "../../app/_generated/actions";
import { firstDraftClickResult } from "../../lib/first-draft-click";
import { excerpt, firstName } from "../../lib/owner-import";
import { reviewHref } from "../../lib/search-targets";
import { useAiNotice } from "../ai-notice";
import { buttonClass, ErrorText, secondaryButtonClass } from "../ui";

type FirstDraftState = { used: boolean; reviewId: string | null; replyStatus: string | null; aiReady: boolean };
type Reply = { id: string; body: string; status: string };
type ReviewBit = { rating: number | null; comment: string | null; reviewer: { displayName: string | null } };
type Submit = { outcome: string; result?: { violations?: { message: string }[] } };


/**
 * Step 6: the first win. The newest review that needs a reply gets one free draft (onboarding.firstDraft, the person's
 * click), then one click posts it: submit with approveNow is the same path as "Post reply" on the review page.
 */
export function FirstStep() {
  const t = useTranslations("welcome.first");
  const tc = useTranslations("common");
  const ai = useAiNotice();
  const [state, setState] = useState<FirstDraftState | null>(null);
  const [reply, setReply] = useState<Reply | null>(null);
  const [busy, setBusy] = useState<"load" | "write" | "post" | null>("load");
  const [outcome, setOutcome] = useState<"posted" | "held" | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [review, setReview] = useState<ReviewBit | null>(null);
  const [text, setText] = useState("");
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setBusy("load");
    setError(null);
    const r = await onboarding_get({});
    if (!r.ok) {
      setBusy(null);
      return setError(r.error.message);
    }
    const s = (r.data as { firstDraft: FirstDraftState }).firstDraft;
    setState(s);
    if (s.reviewId) {
      const rv = await reviews_get({ id: s.reviewId });
      setReview(rv.ok ? (rv.data as { review: ReviewBit }).review : null);
    }
    if (s.reviewId && s.used) {
      const l = await reviewReplies_list({ reviewId: s.reviewId });
      const latest = l.ok ? (l.data as { revisions: Reply[] }).revisions[0] : undefined;
      const draft = latest && latest.status === "draft" ? latest : null;
      setReply(draft);
      setText(draft?.body ?? "");
    }
    setBusy(null);
  }, []);

  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void load();
  }, [load]);

  async function write() {
    setError(null);
    if (!(await ai.ready())) return;
    setBusy("write");
    const r = await onboarding_firstDraft({});
    const out = firstDraftClickResult(r);
    if (out.message) setError(out.message);
    else if (out.aiKey) setError(tc(`aiBlock.${out.aiKey}`));
    await load();
  }

  async function post() {
    if (!reply) return;
    setBusy("post");
    setError(null);
    if (text !== reply.body) {
      const saved = await reviewReplies_updateDraft({ id: reply.id, body: text });
      if (!saved.ok) {
        setBusy(null);
        return setError(saved.error.message);
      }
    }
    const r = await reviewReplies_submit({ id: reply.id, approveNow: true });
    setBusy(null);
    if (!r.ok) return setError(r.error.message);
    const d = r.data as Submit;
    const why = (d.result?.violations ?? []).map((v) => v.message).join(" ");
    if (d.outcome === "approved") setOutcome("posted");
    else {
      setReason(d.outcome === "blocked" ? t("reasonBlocked", { why }) : d.outcome === "needs_acknowledgement" ? t("reasonWarn", { why }) : t("reasonPending"));
      setOutcome("held");
    }
  }

  const href = state?.reviewId ? reviewHref(state.reviewId) : null;

  if (outcome) {
    return (
      <div className="flex flex-col items-start gap-3">
        <p role="status" className={`rounded-control px-3 py-2 text-sm font-semibold ${outcome === "posted" ? "bg-good-bg text-good" : "bg-warn-bg text-warn"}`}>
          {outcome === "posted" ? t("posted") : `${t("held")} ${reason ?? ""}`}
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <Link href="/" className={buttonClass}>{t("home")}</Link>
          {outcome === "held" && href ? <Link href={href} className={secondaryButtonClass}>{t("review")}</Link> : null}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {busy === "load" ? <p role="status" className="text-sm text-muted-foreground">{t("working")}</p> : null}
      {state && !state.reviewId ? <p className="text-sm text-muted-foreground">{t("noReview")}</p> : null}
      {state && state.reviewId && state.used && !reply ? <p className="text-sm text-muted-foreground">{t("done")}</p> : null}
      {state && state.reviewId && !state.used && !state.aiReady ? <p className="text-sm text-muted-foreground">{t("noAi")}</p> : null}
      {review && state?.reviewId ? (
        <div className="flex flex-col gap-1 rounded-control border border-border p-3 text-sm" data-testid="first-review">
          <strong className="text-foreground">{t("reviewFrom", { stars: review.rating ?? 0, name: firstName(review.reviewer.displayName) || t("customer") })}</strong>
          {review.comment ? <span className="text-muted-foreground">{excerpt(review.comment)}</span> : null}
        </div>
      ) : null}
      {reply ? (
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold text-foreground">{t("draftTitle")}</h3>
          {editing ? (
            <textarea aria-label={t("draftTitle")} value={text} onChange={(e) => setText(e.target.value)} rows={5} className="rounded-control border border-input bg-card p-3 text-sm text-foreground" />
          ) : (
            <blockquote className="whitespace-pre-wrap rounded-control border border-border bg-muted p-3 text-sm text-foreground">{text}</blockquote>
          )}
          <button type="button" className={`${secondaryButtonClass} self-start`} onClick={() => setEditing((e) => !e)}>{editing ? t("editDone") : t("edit")}</button>
          <p className="text-sm text-muted-foreground">{t("publicNote")}</p>
        </div>
      ) : null}
      <ErrorText message={error} />
      <div className="flex flex-wrap items-center gap-3">
        {reply ? (
          <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => void post()}>
            {busy === "post" ? t("posting") : t("post")}
          </button>
        ) : state && state.reviewId && !state.used && state.aiReady ? (
          <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => void write()}>
            {busy === "write" ? t("working") : t("write")}
          </button>
        ) : state && !state.reviewId ? (
          <button type="button" className={secondaryButtonClass} disabled={busy !== null} onClick={() => void load()}>
            {t("check")}
          </button>
        ) : null}
        {href && !reply ? <Link href={href} className={secondaryButtonClass}>{t("review")}</Link> : null}
        <Link href="/" className={reply || (state && !state.used) || !state?.reviewId ? secondaryButtonClass : buttonClass}>
          {reply || !state?.reviewId || !state.used ? t("later") : t("home")}
        </Link>
      </div>
      {ai.dialog}
    </div>
  );
}
