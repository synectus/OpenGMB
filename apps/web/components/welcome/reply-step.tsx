"use client";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, type FormEvent } from "react";
import { workspaceSettings_update } from "../../app/_generated/actions";
import { autoApproveMinStarsFor, type AutoReplyChoice } from "../../lib/owner-import";
import { buttonClass, ErrorText } from "../ui";

const OPTIONS: { id: AutoReplyChoice; key: "ask" | "five" | "fourFive" }[] = [
  { id: "ask", key: "ask" },
  { id: "five", key: "five" },
  { id: "four_five", key: "fourFive" },
];

/** Step 5: which replies OpenGMB may post without a click. 1 to 3 star reviews are not part of the question. */
export function ReplyStep({ workspaceId, locked }: { workspaceId: string; locked: boolean }) {
  const t = useTranslations("welcome.reply");
  const router = useRouter();
  const [choice, setChoice] = useState<AutoReplyChoice>("ask");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!locked) {
      setPending(true);
      setError(null);
      // Always sent, so coming back here can turn it off. The click on this button is the recorded consent (the settings
      // keep who turned it on, and when); null clears it.
      const r = await workspaceSettings_update({ workspaceId, autoApproveMinStars: autoApproveMinStarsFor(choice) });
      if (!r.ok) {
        setPending(false);
        return setError(r.error.message);
      }
    }
    router.push("/welcome?step=first");
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4">
      {locked ? <p role="note" className="rounded-control bg-info-bg px-3 py-2 text-sm text-info">{t("locked")}</p> : null}
      <fieldset disabled={pending} hidden={locked} className="flex flex-col gap-2">
        <legend className="sr-only">{t("title")}</legend>
        {OPTIONS.map((o) => (
          <label key={o.id} className="flex cursor-pointer items-start gap-3 rounded-control border border-input bg-card p-3 text-sm has-[:checked]:border-ring has-[:checked]:bg-info-bg">
            <input type="radio" name="autoReply" value={o.id} checked={choice === o.id} onChange={() => setChoice(o.id)} className="mt-1" />
            <span className="flex flex-col">
              <strong className="text-foreground">{t(`${o.key}.title`)}</strong>
              <span className="text-muted-foreground">{t(`${o.key}.text`)}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {locked ? null : <p className="text-sm text-muted-foreground">{t("always")}</p>}
      {choice !== "ask" ? <p role="note" className="rounded-control bg-warn-bg px-3 py-2 text-sm text-warn">{t("consent")}</p> : null}
      <ErrorText message={error} />
      <button type="submit" className={`${buttonClass} self-start`} disabled={pending}>
        {pending ? t("saving") : t("button")}
      </button>
    </form>
  );
}
