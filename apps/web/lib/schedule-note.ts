import { formatDateTime, formatDayKey, formatTime, zoneLabel, type DateFormat } from "@opengmb/core/time";
import type { T } from "./posts-lists";

/** The zone names a browser may report for a zone core calls something else. */
const CANON: Record<string, string> = { "Asia/Calcutta": "Asia/Kolkata" };
const canon = (z: string) => CANON[z] ?? z;
export const sameZone = (a: string, b: string) => canon(a) === canon(b);

/**
 * TZ1: the sentences under the schedule picker. `zones` are the distinct zones of the locations the post goes
 * to; `wall` the picked datetime-local value; `instant` what it means in `zones[0]` (null for nothing valid
 * picked). `viewerZone` is the browser's zone, null until the page has mounted (the server cannot know it),
 * and `now` the current time in ms (null on the server, which shows no clock). Pure, so both the "same zone" and "different zone" wordings are tested.
 */
export function scheduleNotes(
  t: T,
  o: { zones: string[]; wall: string; instant: string | null; dateFormat: DateFormat; viewerZone: string | null; now: number | null },
): string[] {
  const { zones, wall, instant, dateFormat, viewerZone, now } = o;
  const [date = "", time = ""] = wall.split("T");
  if (zones.length > 1) {
    return [date && time ? t("pick.zoneNoteBulk", { wallTime: `${formatDayKey(date, dateFormat)} ${time}` }) : t("pick.zoneNoteBulkEmpty")];
  }
  const zone = zones[0] ?? "UTC";
  const label = zoneLabel(zone, instant ?? now ?? undefined);
  const differs = viewerZone !== null && !sameZone(viewerZone, zone);
  const fmt = (zoneId: string, at: string | number) => formatDateTime(at, { timeZone: zoneId, dateFormat }, false);
  const lines: string[] = [];
  if (!instant) lines.push(t("pick.zoneNoteEmpty", { zone, label }));
  else if (differs) {
    lines.push(t("pick.zoneNoteDiffers", { localTime: fmt(zone, instant), zone, label, viewerTime: fmt(viewerZone!, instant), viewerZone }));
  } else lines.push(t("pick.zoneNoteSame", { localTime: fmt(zone, instant), zone, label }));
  if (now !== null) lines.push(
    differs
      ? t("pick.nowDiffers", { zoneNow: formatTime(now, zone), zone, viewerNow: formatTime(now, viewerZone!), viewerZone })
      : t("pick.nowSame", { zoneNow: formatTime(now, zone) }),
  );
  return lines;
}
