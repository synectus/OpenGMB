"use client";
import { useId, useSyncExternalStore } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { dayKey } from "@opengmb/core/time";
import { sendTimeInstant, sendTimeProblem } from "../lib/posts";
import { scheduleNotes } from "../lib/schedule-note";
import { useTimeFormat } from "./time-format-provider";
import { ErrorText, inputClass, linkClass, secondaryButtonClass } from "./ui";

const DEFAULT_TIME = "09:00";

// The browser's zone and clock exist only on the client: the server render and the hydrating render read null, then the real values.
const subscribeNone = () => () => {};
const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || null;
const subscribeClock = (notify: () => void) => {
  const tick = setInterval(notify, 30_000);
  return () => clearInterval(tick);
};
const clockNow = () => Math.floor(Date.now() / 30_000) * 30_000;
const noClock = () => null;
/** Today in the earliest of the zones: a date before it is already past everywhere. */
const earliestToday = (zones: string[], now: number) => zones.map((z) => dayKey(now, z)).sort()[0]!;

/**
 * Date and time of a send, read in the zone of the location it goes to (never the browser's; TZ1): `zones` are the
 * distinct zones of the locations picked, and with several the same wall time is read in each. The note says which
 * zone it is, and what it is where the viewer is. `fixLocationId` is the location to open the time zone fix for.
 * `value` is a
 * datetime-local string ("2026-10-19T09:00"), "" for nothing picked; a half-picked value ("2026-10-19T")
 * is kept so the other input can be filled next. Shows the zone, what the pick means as an instant,
 * and a message for a time that has passed (the buttons that save are onClick handlers, so the
 * browser's own `min` check never runs: callers also check with `sendTimeProblem`).
 */
export function SchedulePicker({
  label,
  value,
  onChange,
  workspaceId,
  zones,
  fixLocationId = null,
  canFixZone = false,
  disabled = false,
  clearable = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** The client the post belongs to: its date format, and the zone when `zones` is empty. */
  workspaceId: string;
  zones?: string[];
  fixLocationId?: string | null;
  /** Only owners and admins can change a zone (the profile panel hides the buttons from others): others see plain text. */
  canFixZone?: boolean;
  disabled?: boolean;
  clearable?: boolean;
}) {
  const id = useId();
  const t = useTranslations("posts");
  const tf = useTimeFormat();
  const shown = zones?.length ? zones : [tf.zone(workspaceId)];
  const zone = shown[0]!;
  const viewerZone = useSyncExternalStore(subscribeNone, browserZone, noClock);
  const now = useSyncExternalStore(subscribeClock, clockNow, noClock);
  const [date = "", time = ""] = value.split("T");
  // Every zone the post goes to: a time can have passed in one and not another.
  const problem = shown.map((z) => sendTimeProblem(t, value, z)).find((p) => p !== null) ?? null;
  const instant = problem ? null : sendTimeInstant(value, zone);
  const notes = scheduleNotes(t, { zones: shown, wall: value, instant, dateFormat: tf.dateFormat(workspaceId), viewerZone, now });
  // Known only on the client, so the server render and hydration agree (no `min` until then).
  const today = now === null ? undefined : earliestToday(shown, now);
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5 border-0 p-0">
      <legend className="mb-1.5 text-[13px] font-semibold text-foreground">{label}</legend>
      <div className="flex flex-wrap items-end gap-2.5">
        <label htmlFor={`${id}-date`} className="flex flex-col gap-1 text-xs text-muted-foreground">
          {t("pick.date")}
          <input
            id={`${id}-date`}
            type="date"
            className={inputClass}
            value={date}
            min={today}
            disabled={disabled}
            onChange={(e) => onChange(e.target.value ? `${e.target.value}T${time || DEFAULT_TIME}` : "")}
          />
        </label>
        <label htmlFor={`${id}-time`} className="flex flex-col gap-1 text-xs text-muted-foreground">
          {t("pick.time")}
          <input
            id={`${id}-time`}
            type="time"
            className={inputClass}
            value={time}
            disabled={disabled}
            onChange={(e) => onChange(`${date}T${e.target.value}`)}
          />
        </label>
        {clearable && value !== "" && (
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={disabled}
            onClick={() => onChange("")}
          >
            {t("common.clear")}
          </button>
        )}
      </div>
      <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
        {/* Only the go-live sentence is announced; the clock line below changes every minute. */}
        <p role="status" className={instant ? "font-medium text-foreground" : undefined}>
          {notes[0]}
        </p>
        {notes.slice(1).map((n, i) => (
          <p key={i}>{n}</p>
        ))}
        {fixLocationId && (
          <p>
            {canFixZone ? (
              <Link href={`/locations/${fixLocationId}/profile#time-zone`} className={linkClass}>
                {t("pick.changeZone")}
              </Link>
            ) : (
              t("pick.changeZoneAsk")
            )}
          </p>
        )}
      </div>
      <ErrorText message={problem} />
    </fieldset>
  );
}
