import { describe, expect, it } from "vitest";
import { calendarGrid } from "../components/post-calendar";
import { makeTimeFormat } from "./time-format";

describe("calendarGrid fetch range (TZ1)", () => {
  const tf = makeTimeFormat({ zones: [{ id: "w", timeZone: "America/Chicago", dateFormat: "YYYY-MM-DD" }], workspaceId: "w" });
  it("fetches a day more on each side, so a post in a zone ahead of the client on the grid's first day is not dropped", () => {
    const g = calendarGrid("2026-12", tf, "w");
    expect(g.fetchFrom.getTime()).toBe(g.start.getTime() - 86_400_000);
    expect(g.fetchTo.getTime()).toBe(g.end.getTime() + 86_400_000);
    // 2026-11-30 (a Monday) 09:00 in Sydney is 2026-11-29 22:00Z, which is before Chicago's grid start (2026-11-30 06:00Z): inside the fetch.
    const sydney = Date.parse("2026-11-29T22:00:00Z");
    expect(sydney).toBeLessThan(g.start.getTime());
    expect(sydney).toBeGreaterThanOrEqual(g.fetchFrom.getTime());
  });
});
