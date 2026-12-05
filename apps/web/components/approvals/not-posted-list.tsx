"use client";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { reviewReplies_publish, reviewReplies_reject } from "../../app/_generated/actions";
import { ageLabel } from "../../lib/approvals";
import { actionErrorCode, failureProblem } from "../../lib/failure-labels";
import { useProblemText } from "../use-problem-text";
import type { NotPostedRow } from "../../lib/not-posted-types";
import { buttonClass, ErrorText, secondaryButtonClass } from "../ui";

type Failure = { code: string; message: string };

/** Replies approved before approving posted. Nothing here goes out without a click on this page. */
export function NotPostedList({ rows: initial, now, truncated = false }: { rows: NotPostedRow[]; now: number; truncated?: boolean }) {
  const t = useTranslations("approvals");
  const problemOf = useProblemText();
  const router = useRouter();
  const [rows, setRows] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});

  const eligible = rows.filter((r) => r.skip === null);
  const skippedNotes = rows.filter((r) => r.skip === "notes").length;
  const skippedReplied = rows.filter((r) => r.skip === "already_replied").length;
  const drop = (ids: string[]) => setRows((rs) => rs.filter((r) => !ids.includes(r.replyId)));
  const problem = (e: Failure) => `${t("notPosted.failed")} ${problemOf(failureProblem(actionErrorCode(e), "reply"))}`;

  async function post(id: string) {
    setBusy(true);
    setError(null);
    setSummary(null);
    const r = await reviewReplies_publish({ id });
    setBusy(false);
    if (!r.ok) return setError(problem(r.error));
    drop([id]);
    router.refresh();
  }

  async function sendBack(id: string) {
    setBusy(true);
    setError(null);
    setSummary(null);
    const r = await reviewReplies_reject({ id, reason: t("notPosted.sendBackReason") });
    setBusy(false);
    if (!r.ok) return setError(problem(r.error));
    drop([id]);
    router.refresh();
  }

  async function postAll() {
    if (!window.confirm(t("notPosted.confirmAll", { n: eligible.length }))) return;
    setBusy(true);
    setError(null);
    setSummary(null);
    const done: string[] = [];
    const errors: { replyId: string; text: string }[] = [];
    for (const row of eligible) {
      const r = await reviewReplies_publish({ id: row.replyId });
      if (r.ok) done.push(row.replyId);
      else errors.push({ replyId: row.replyId, text: problem(r.error) });
    }
    drop(done);
    setRowErrors(Object.fromEntries(errors.map((e) => [e.replyId, e.text])));
    setBusy(false);
    setSummary(
      t("notPosted.summary", { queued: done.length, skipped: skippedNotes + skippedReplied, failed: errors.length }) +
        (skippedNotes ? ` ${t("notPosted.skippedNotes", { n: skippedNotes })}` : "") +
        (skippedReplied ? ` ${t("notPosted.skippedReplied", { n: skippedReplied })}` : ""),
    );
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className={buttonClass} disabled={busy || eligible.length === 0} onClick={postAll}>
          {t("notPosted.postAll", { n: eligible.length })}
        </button>
        {skippedNotes + skippedReplied > 0 && (
          <span className="text-[13px] text-muted-foreground">
            {t("notPosted.willSkip", { n: skippedNotes + skippedReplied })}
          </span>
        )}
      </div>
      {summary && (
        <p role="status" className="rounded-control border border-border bg-muted px-3 py-2 text-sm">
          {summary}
        </p>
      )}
      <ErrorText message={error} />
      {truncated && <p className="text-[13px] text-muted-foreground">{t("notPosted.truncated", { n: rows.length })}</p>}
      <ul className="flex flex-col gap-3">
        {rows.map((r) => (
          <li key={r.replyId} className="flex flex-col gap-2 rounded-xl border border-border bg-card p-4 shadow-card">
            <p className="text-[13px] text-muted-foreground">
              {r.locationName}
              {r.rating !== null ? ` · ${r.rating}★` : ""}
              {r.reviewer ? ` · ${r.reviewer}` : ""}
              {r.approvedAt ? ` · ${t("notPosted.age", { age: ageLabel(r.approvedAt, now) })}` : ""}
            </p>
            {r.review && <p className="whitespace-pre-wrap text-sm text-muted-foreground">{r.review}</p>}
            <p className="whitespace-pre-wrap rounded-lg bg-muted p-3 text-sm">{r.reply}</p>
            {rowErrors[r.replyId] && (
              <p role="alert" className="rounded-lg border border-bad-border bg-bad-bg px-3 py-2 text-[13px] text-bad">
                {rowErrors[r.replyId]}
              </p>
            )}
            {r.skip && (
              <p role="note" className="rounded-lg border border-warn-border bg-warn-bg px-3 py-2 text-[13px] text-warn">
                {t(`notPosted.skip.${r.skip}`)}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <button type="button" className={buttonClass} disabled={busy} onClick={() => post(r.replyId)}>
                {t("notPosted.post")}
              </button>
              <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => sendBack(r.replyId)}>
                {t("notPosted.sendBack")}
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
