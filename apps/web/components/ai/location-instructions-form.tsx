"use client";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { aiVoice_setLocation } from "../../app/_generated/actions";
import { buttonClass, ErrorText, inputClass } from "../ui";

// The same characters setLocation refuses (core ai/voice.ts LOCATION_INSTRUCTIONS_BAD_CHARS; a client component cannot import core).
const BAD_CHARS = /[<>[\]`"\u201c\u201d]/;

/** OM6: extra instructions for the AI reply drafts of one location. They add to the workspace voice (AiVoiceForm). */
export function LocationInstructionsForm({
  locationId,
  initial,
  maxChars,
  restricted,
}: {
  locationId: string;
  initial: string;
  maxChars: number;
  /** Replies for this location are restricted: the text is kept but not used. */
  restricted: boolean;
}) {
  const t = useTranslations("aiVoice");
  const router = useRouter();
  const [text, setText] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [pending, setPending] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (BAD_CHARS.test(text)) return setError(t("locBadChars"));
    setPending(true);
    setError(null);
    const r = await aiVoice_setLocation({ locationId, instructions: text });
    setPending(false);
    if (!r.ok) return setError(`${r.error.code}: ${r.error.message}`);
    setText((r.data as { instructions: string }).instructions);
    setSaved(true);
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-2.5">
      <p className="text-sm text-muted-foreground">{t("locIntro")}</p>
      {restricted && (
        <p role="note" className="rounded-control border border-warn-border bg-warn-bg px-3 py-2 text-sm text-warn">
          {t("locRestricted")}
        </p>
      )}
      <label className="flex flex-col gap-1 text-sm font-medium">
        {t("locLabel")}
        <textarea
          className={inputClass}
          rows={4}
          value={text}
          maxLength={maxChars}
          placeholder={t("locPlaceholder")}
          disabled={pending}
          onChange={(e) => {
            setSaved(false);
            setText(e.target.value);
          }}
        />
        <span className="text-xs font-normal text-muted-foreground">{t("locCount", { count: text.length, max: maxChars })}</span>
      </label>
      <ErrorText message={error} />
      <div className="flex items-center gap-3">
        <button type="submit" className={buttonClass} disabled={pending}>
          {pending ? t("saving") : t("locSave")}
        </button>
        {saved && (
          <span className="text-sm text-good" role="status">
            {t("saved")}
          </span>
        )}
      </div>
    </form>
  );
}
