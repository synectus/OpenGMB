"use client";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { googleConnections_connect, googleConnections_connectSample } from "../../app/_generated/actions";
import { buttonClass, ErrorText, secondaryButtonClass } from "../ui";

/** A picture of Google's permission screen with the one box that matters marked. Not Google's own screen. */
function ConsentPicture() {
  const t = useTranslations("welcome.connect");
  return (
    <figure aria-label={t("pictureTitle")} className="flex flex-col gap-3 rounded-panel border border-border bg-muted p-4">
      <div aria-hidden className="mx-auto flex w-full max-w-sm flex-col gap-3 rounded-panel border border-border bg-card p-4 shadow-card">
        <p className="text-sm font-semibold text-foreground">{t("mockHeading")}</p>
        <div className="flex items-center gap-3 rounded-control border-2 border-ring bg-info-bg p-2.5">
          <span className="grid size-5 shrink-0 place-items-center rounded-sm bg-primary text-primary-foreground">
            <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={3}>
              <path d="M5 12l5 5L19 7" />
            </svg>
          </span>
          <span className="flex-1 text-sm font-semibold text-foreground">{t("mockBox")}</span>
          <span className="rounded-full bg-primary px-2 py-0.5 text-xs font-semibold text-primary-foreground">{t("mockHint")}</span>
        </div>
        <div className="flex items-center gap-3 rounded-control border border-border p-2.5">
          <span className="size-5 shrink-0 rounded-sm border border-input bg-card" />
          <span className="text-sm text-muted-foreground">{t("mockOther")}</span>
        </div>
      </div>
      <figcaption className="flex flex-col gap-1">
        <strong className="text-sm text-foreground">{t("pictureTitle")}</strong>
        <span className="text-sm text-muted-foreground">{t("pictureText")}</span>
      </figcaption>
    </figure>
  );
}

/** Step 2: connect the Google account that owns the business profile, then come straight back (cookie read by the callback). */
export function ConnectStep({ sampleAvailable, errorText }: { sampleAvailable: boolean; errorText: string | null }) {
  const t = useTranslations("welcome.connect");
  const router = useRouter();
  const [error, setError] = useState<string | null>(errorText);
  const [pending, setPending] = useState(false);

  async function connect() {
    setPending(true);
    setError(null);
    const r = await googleConnections_connect({});
    if (!r.ok) {
      setPending(false);
      return setError(r.error.message);
    }
    // The server sets the (HttpOnly) cookie the callback uses to bring the person back here.
    const armed = await fetch("/api/welcome/arm", { method: "POST" }).catch(() => null);
    if (!armed?.ok) {
      setPending(false);
      return setError(t("armFailed"));
    }
    window.location.assign((r.data as { authUrl: string }).authUrl);
  }

  async function sample() {
    setPending(true);
    setError(null);
    const r = await googleConnections_connectSample({});
    setPending(false);
    if (!r.ok) return setError(r.error.message);
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-4">
      <ConsentPicture />
      <div className="flex flex-col items-start gap-2">
        <button type="button" className={buttonClass} disabled={pending} onClick={() => void connect()}>
          {pending ? t("sending") : t("button")}
        </button>
        <p className="text-sm text-muted-foreground">{t("note")}</p>
      </div>
      {sampleAvailable ? (
        <div className="flex flex-col items-start gap-2 border-t border-border pt-4">
          <button type="button" className={secondaryButtonClass} disabled={pending} onClick={() => void sample()}>
            {t("sampleButton")}
          </button>
          <p className="text-sm text-muted-foreground">{t("sampleNote")}</p>
        </div>
      ) : null}
      <ErrorText message={error} />
    </div>
  );
}
