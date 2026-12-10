"use client";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { reviews_setNoReply } from "../app/_generated/actions";
import { actionErrorCode } from "../lib/failure-labels";
import { ProblemNotice } from "./problem-notice";
import { secondaryButtonClass } from "./ui";

/** OM5: a review someone marked "no reply needed" can be answered after all: this takes the mark off. */
export function ReplyAnyway({ reviewId, note }: { reviewId: string; note: string }) {
  const t = useTranslations("reviews.reply");
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function undo() {
    setBusy(true);
    setError(null);
    const r = await reviews_setNoReply({ reviewId, noReply: false });
    if (!r.ok) {
      setBusy(false);
      setError(actionErrorCode(r.error));
      return;
    }
    router.refresh();
  }
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-control bg-muted px-3 py-2 text-sm text-muted-foreground">
      <span className="flex-1">{note}</span>
      <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => void undo()}>
        {t("replyAnyway")}
      </button>
      {error && <ProblemNotice code={error} ctx="reply" className="w-full" />}
    </div>
  );
}
