"use client";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState, useTransition } from "react";
import { onboarding_update } from "../app/_generated/actions";
import { buttonClass, ErrorText, secondaryButtonClass } from "./ui";

/**
 * OM4: flips the whole organization between the simple menu (own_business) and the full agency menu. It is saved on the
 * organization, so it changes the menu, Home and Reviews for everyone in it: a confirm step says so before anything is saved.
 */
export function AccountModeSwitch({ to, orgName }: { to: "own_business" | "agency"; orgName: string }) {
  const router = useRouter();
  const t = useTranslations("account.mode");
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const wasAsking = useRef(false);
  // Opening the confirm puts focus on the safe choice (Cancel); closing it (cancel or saved) hands focus back to the trigger.
  useEffect(() => {
    if (asking) cancel.current?.focus();
    else if (wasAsking.current) trigger.current?.focus();
    wasAsking.current = asking;
  }, [asking]);
  if (!asking)
    return (
      <button ref={trigger} type="button" className={secondaryButtonClass} onClick={() => setAsking(true)}>
        {to === "agency" ? t("toAgency") : t("toSimple")}
      </button>
    );
  return (
    <div role="group" aria-label={t("confirmLabel")} aria-describedby="mode-confirm-text" className="flex flex-col items-start gap-3">
      <p id="mode-confirm-text" className="text-sm font-medium">{t("confirm", { org: orgName })}</p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={pending}
          className={buttonClass}
          onClick={() =>
            start(async () => {
              setError(null);
              const r = await onboarding_update({ accountKind: to });
              if (!r.ok) return setError(`${r.error.code}: ${r.error.message}`);
              setAsking(false);
              router.refresh();
            })
          }
        >
          {to === "agency" ? t("confirmAgency") : t("confirmSimple")}
        </button>
        <button ref={cancel} type="button" disabled={pending} className={secondaryButtonClass} onClick={() => setAsking(false)}>
          {t("cancel")}
        </button>
      </div>
      <ErrorText message={error} />
    </div>
  );
}
