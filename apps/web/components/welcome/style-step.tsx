"use client";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, type FormEvent } from "react";
import { aiVoice_update, workspaces_setPostLanguage } from "../../app/_generated/actions";
import { TONE_CHOICES, type ToneId } from "../../lib/owner-import";
import { buttonClass, ErrorText, inputClass } from "../ui";

type Props = {
  workspaceId: string;
  businessName: string;
  market: "us" | "au" | "in";
  languages: { code: string; label: string }[];
};

/** Step 4: tone, sign-off and language. The AI reads the tone and sign-off; the market (spelling) comes from the time zone. */
export function StyleStep({ workspaceId, businessName, market, languages }: Props) {
  const t = useTranslations("welcome.style");
  const router = useRouter();
  const [tone, setTone] = useState<ToneId>("warm");
  const [language, setLanguage] = useState("en");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const signOff = String(new FormData(e.currentTarget).get("signOff") ?? "");
    setPending(true);
    setError(null);
    const v = await aiVoice_update({ workspaceId, tone: TONE_CHOICES.find((c) => c.id === tone)!.tone, signOff });
    if (!v.ok) {
      setPending(false);
      return setError(v.error.message);
    }
    const l = await workspaces_setPostLanguage({ workspaceId, language: language as "en" });
    if (!l.ok) {
      setPending(false);
      return setError(l.error.message);
    }
    router.push("/welcome?step=reply");
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4">
      <fieldset disabled={pending} className="flex flex-col gap-4">
        <div role="radiogroup" aria-labelledby="tone-h" className="flex flex-col gap-2">
          <span id="tone-h" className="text-sm font-semibold text-foreground">{t("toneLabel")}</span>
          {TONE_CHOICES.map((c) => (
            <label key={c.id} className="flex cursor-pointer items-center gap-3 rounded-control border border-input bg-card p-3 text-sm has-[:checked]:border-ring has-[:checked]:bg-info-bg">
              <input type="radio" name="tone" value={c.id} checked={tone === c.id} onChange={() => setTone(c.id)} />
              {t(`tone.${c.id}`)}
            </label>
          ))}
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="signOff" className="text-sm font-semibold text-foreground">{t("signOffLabel")}</label>
          <input id="signOff" name="signOff" maxLength={200} defaultValue={t("signOffDefault", { name: businessName })} className={inputClass} />
          <span className="text-sm text-muted-foreground">{t("signOffHint")}</span>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="language" className="text-sm font-semibold text-foreground">{t("languageLabel")}</label>
          <select id="language" value={language} onChange={(e) => setLanguage(e.target.value)} className={inputClass}>
            {languages.map((l) => (
              <option key={l.code} value={l.code}>{l.label}</option>
            ))}
          </select>
          <span className="text-sm text-muted-foreground">{t("languageHint")}</span>
          {language === "en" ? <span className="text-sm text-foreground">{t("market", { market: t(`markets.${market}`) })}</span> : null}
        </div>
      </fieldset>
      <ErrorText message={error} />
      <button type="submit" className={`${buttonClass} self-start`} disabled={pending}>
        {pending ? t("saving") : t("button")}
      </button>
    </form>
  );
}
