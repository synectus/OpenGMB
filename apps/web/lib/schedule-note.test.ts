import { describe, expect, it } from "vitest";
import { createTranslator } from "next-intl";
import { PAGES } from "../messages/pages";
import { scheduleNotes } from "./schedule-note";
import { sendTimeInstant } from "./posts";
import { tEn } from "./posts-test-t";

const NOW = Date.UTC(2099, 5, 15, 12, 0); // 2099-06-15 12:00Z
const base = { dateFormat: "YYYY-MM-DD" as const, now: NOW };
const kolkata = (wall: string) => sendTimeInstant(wall, "Asia/Kolkata");

describe("the schedule picker's notes (TZ1)", () => {
  it("different zone: says where it goes live, in the business's zone, and what that is where the viewer is", () => {
    const wall = "2099-06-16T09:00";
    const out = scheduleNotes(tEn, { ...base, zones: ["Asia/Kolkata"], wall, instant: kolkata(wall), viewerZone: "America/Chicago" });
    expect(out[0]).toBe("This post goes live at 2099-06-16 09:00 in Asia/Kolkata (IST), the business's time zone. That is 2099-06-15 22:30 where you are (America/Chicago).");
    expect(out[1]).toBe("It is 17:30 in Asia/Kolkata now, and 07:00 where you are (America/Chicago).");
  });
  it("same zone: no 'where you are' sentence", () => {
    const wall = "2099-06-16T09:00";
    const out = scheduleNotes(tEn, { ...base, zones: ["Asia/Kolkata"], wall, instant: kolkata(wall), viewerZone: "Asia/Kolkata" });
    expect(out[0]).toBe("This post goes live at 2099-06-16 09:00 in Asia/Kolkata (IST), the business's time zone.");
    expect(out[0]).not.toContain("where you are");
    expect(out[1]).toBe("It is 17:30 there now.");
  });
  it("the browser's Asia/Calcutta is the same zone as Asia/Kolkata", () => {
    const wall = "2099-06-16T09:00";
    const out = scheduleNotes(tEn, { ...base, zones: ["Asia/Kolkata"], wall, instant: kolkata(wall), viewerZone: "Asia/Calcutta" });
    expect(out[0]).not.toContain("where you are");
  });
  it("before the browser zone is known (server render) it does not claim a difference", () => {
    const out = scheduleNotes(tEn, { ...base, zones: ["Asia/Kolkata"], wall: "", instant: null, viewerZone: null });
    expect(out[0]).toBe("Times are in Asia/Kolkata (IST), the business's time zone.");
  });
  it("on the server there is no clock, so no 'now' line", () => {
    expect(scheduleNotes(tEn, { ...base, now: null, zones: ["Asia/Kolkata"], wall: "", instant: null, viewerZone: null })).toEqual(["Times are in Asia/Kolkata (IST), the business's time zone."]);
  });
  it("several zones: each location posts at the same wall time in its own zone", () => {
    expect(scheduleNotes(tEn, { ...base, zones: ["Australia/Sydney", "Australia/Perth"], wall: "2099-06-16T09:00", instant: null, viewerZone: "UTC" })).toEqual([
      "Each location posts at 2099-06-16 09:00 in its own time zone.",
    ]);
    expect(scheduleNotes(tEn, { ...base, zones: ["Australia/Sydney", "Australia/Perth"], wall: "", instant: null, viewerZone: "UTC" })[0]).toContain("in its own time zone");
  });
  it("uses the client's date format", () => {
    const wall = "2099-06-16T09:00";
    const out = scheduleNotes(tEn, { ...base, dateFormat: "DD/MM/YYYY", zones: ["Asia/Kolkata"], wall, instant: kolkata(wall), viewerZone: "Asia/Kolkata" });
    expect(out[0]).toContain("16/06/2099 09:00");
  });
  it.each(["hi", "es"] as const)("%s has every sentence, and none uses an em dash", (locale) => {
    const t = createTranslator({ locale, messages: { posts: PAGES.posts[locale] }, namespace: "posts" }) as unknown as typeof tEn;
    const wall = "2099-06-16T09:00";
    const lines = [
      ...scheduleNotes(t, { ...base, zones: ["Asia/Kolkata"], wall, instant: kolkata(wall), viewerZone: "America/Chicago" }),
      ...scheduleNotes(t, { ...base, zones: ["Asia/Kolkata"], wall, instant: kolkata(wall), viewerZone: "Asia/Kolkata" }),
      ...scheduleNotes(t, { ...base, zones: ["Asia/Kolkata", "UTC"], wall, instant: null, viewerZone: "UTC" }),
      t("pick.changeZone"),
      t("pick.changeZoneAsk"),
    ];
    for (const l of lines) {
      expect(l).not.toMatch(/posts\.pick|\{|—/);
      expect(l.length).toBeGreaterThan(10);
    }
    expect(lines[0]).toContain("Asia/Kolkata");
    expect(lines[0]).toContain("America/Chicago");
  });
});
