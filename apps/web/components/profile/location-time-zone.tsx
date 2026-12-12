"use client";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition, type FormEvent } from "react";
import { isValidTimeZone, timeZoneList, zoneLabel } from "@opengmb/core/time";
import { locations_timeZone_reset, locations_timeZone_set } from "../../app/_generated/actions";
import { runCall } from "../post-card";
import { buttonClass, ErrorText, inputClass, secondaryButtonClass } from "../ui";
import { fieldLabelClass, h2Class, hintClass, sectionClass } from "./section";

/**
 * TZ1: the zone this location's posts are scheduled and shown in. It comes from the address; owners and admins can
 * change it when the address gave the wrong one, and go back to the address's zone afterwards.
 */
export function LocationTimeZone({
  locationId,
  timeZone,
  source,
  canEdit,
}: {
  locationId: string;
  /** The zone in use (the location's own, else the client's). */
  timeZone: string;
  source: "derived" | "manual" | null;
  canEdit: boolean;
}) {
  const t = useTranslations("profile");
  const router = useRouter();
  const [pending, start] = useTransition();
  const [open, setOpen] = useState(false);
  const [zone, setZone] = useState(timeZone);
  const [error, setError] = useState<string | null>(null);

  function save(e: FormEvent) {
    e.preventDefault();
    if (!isValidTimeZone(zone)) return setError(t("timeZone.invalid"));
    setError(null);
    start(async () => {
      const r = await runCall(() => locations_timeZone_set({ locationId, timeZone: zone }) as never);
      if ("error" in r) return setError(r.error);
      setOpen(false);
      router.refresh();
    });
  }

  function useAddress() {
    setError(null);
    start(async () => {
      const r = await runCall(() => locations_timeZone_reset({ locationId }) as never);
      if ("error" in r) return setError(r.error);
      router.refresh();
    });
  }

  return (
    <section id="time-zone" aria-label={t("timeZone.title")} className={`${sectionClass} scroll-mt-20`}>
      <h2 className={h2Class}>{t("timeZone.title")}</h2>
      <p role="status" className="text-sm">
        {t("timeZone.current", { zone: timeZone, label: zoneLabel(timeZone) })}{" "}
        {source === "manual" ? t("timeZone.manual") : source === "derived" ? t("timeZone.derived") : t("timeZone.none")}
      </p>
      <p className={hintClass}>{t("timeZone.note")}</p>
      {canEdit && !open && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className={secondaryButtonClass} onClick={() => setOpen(true)} disabled={pending}>
            {t("timeZone.change")}
          </button>
          {source === "manual" && (
            <button type="button" className={secondaryButtonClass} onClick={useAddress} disabled={pending}>
              {t("timeZone.useAddress")}
            </button>
          )}
        </div>
      )}
      {canEdit && open && (
        <form onSubmit={save} className="flex flex-col gap-3">
          <label className={fieldLabelClass}>
            {t("timeZone.pick")}
            <select className={inputClass} value={zone} onChange={(e) => setZone(e.target.value)}>
              {[...new Set([zone, ...timeZoneList()])].sort().map((z) => (
                <option key={z} value={z}>
                  {z}
                </option>
              ))}
            </select>
          </label>
          <div className="flex flex-wrap gap-2">
            <button type="submit" className={buttonClass} disabled={pending}>
              {t("timeZone.save")}
            </button>
            <button type="button" className={secondaryButtonClass} onClick={() => { setOpen(false); setError(null); }} disabled={pending}>
              {t("timeZone.cancel")}
            </button>
          </div>
        </form>
      )}
      <ErrorText message={error} />
    </section>
  );
}
