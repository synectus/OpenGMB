"use client";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { locations_setStatus } from "../../app/_generated/actions";
import { setStatusOutcome } from "../../lib/locations";
import { buttonClass, secondaryButtonClass } from "../ui";

/**
 * Takes a location off OpenGMB (stops syncing, frees the Google location for an import by any account) without
 * touching Google. It is `locations.setStatus` inactive: the history stays and importing the location again brings it back.
 */
export function RemoveFromOpenGmb({ id, name }: { id: string; name: string }) {
  const t = useTranslations("locations");
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const remove = () =>
    start(async () => {
      setError(null);
      const o = setStatusOutcome(await locations_setStatus({ locationIds: [id], status: "inactive" }));
      if (o !== null) {
        setError(typeof o === "string" ? t("notFoundMessage") : o.raw);
        return;
      }
      setConfirming(false);
      router.refresh();
    });
  return (
    <section id="remove" aria-labelledby="remove-title" className="flex flex-col gap-2 rounded-control border border-border p-4 text-sm">
      <h3 id="remove-title" className="font-semibold text-foreground">
        {t("removeTitle")}
      </h3>
      <p className="text-muted-foreground">{t("removeDesc")}</p>
      {confirming ? (
        <div role="group" aria-label={t("removeAria", { name })} className="flex flex-col gap-2">
          <p className="font-medium text-foreground">{t("removeConfirm", { name })}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={pending} className={buttonClass} onClick={remove}>
              {t("removeYes")}
            </button>
            <button type="button" disabled={pending} className={secondaryButtonClass} onClick={() => setConfirming(false)}>
              {t("removeNo")}
            </button>
          </div>
        </div>
      ) : (
        <div>
          <button type="button" aria-label={t("removeAria", { name })} className={secondaryButtonClass} onClick={() => setConfirming(true)}>
            {t("removeButton")}
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs font-medium text-bad">
          {error}
        </p>
      )}
    </section>
  );
}
