import { describe, expect, it } from "vitest";
import { STATUS } from "../config/status";
import { toBars, googleSlotState } from "./bars";
import { NOW, row, slotAgo } from "./fixtures";

const PARTS = ["web", "worker", "database"] as const;

describe("toBars", () => {
  it("canary: no rows gives 56 no_data bars per part, aligned to UTC 3-hour boundaries, ending at the next boundary", () => {
    const bars = toBars([], NOW, [...PARTS]);
    for (const p of PARTS) {
      expect(bars[p]).toHaveLength(56);
      expect(bars[p].every((b) => b.state === "no_data")).toBe(true);
      for (const b of bars[p]) {
        const s = new Date(b.start);
        expect(s.getUTCHours() % 3).toBe(0);
        expect(s.getUTCMinutes()).toBe(0);
        expect(new Date(b.end).getTime() - s.getTime()).toBe(STATUS.barMs);
      }
    }
    expect(bars.web[55]!.end).toBe("2026-11-13T12:00:00.000Z");
    expect(bars.web[0]!.start).toBe("2026-11-06T12:00:00.000Z");
  });

  it("one degraded worker slot makes exactly that bar degraded; other bars with rows are operational", () => {
    // NOW is 10:20, so slot 0 and 1 sit in the 09:00 bar; slot 40 (about 3 hours earlier) in an earlier bar.
    const rows = Array.from({ length: 46 }, (_, n) => row(n, n === 1 ? { worker: 1 } : {}));
    const b = toBars(rows, NOW, [...PARTS]).worker;
    expect(b.filter((x) => x.state === "degraded")).toHaveLength(1);
    expect(b.filter((x) => x.state === "operational")).toHaveLength(1);
    expect(b.filter((x) => x.state === "no_data")).toHaveLength(54);
    expect(b[55]!.state).toBe("degraded");
  });

  it("the worst state wins inside a bar", () => {
    const rows = [row(0, { worker: 1 }), row(1, { worker: 2 }), row(2, { worker: 0 })];
    expect(toBars(rows, NOW, [...PARTS]).worker[55]!.state).toBe("down");
  });

  it("a part never observed in a bar is no_data for that part only", () => {
    const rows = [row(0, { web: null }), row(1, { web: null })];
    const bars = toBars(rows, NOW, [...PARTS]);
    expect(bars.web[55]!.state).toBe("no_data");
    expect(bars.worker[55]!.state).toBe("operational");
  });

  it("ignores rows outside the 7 day window", () => {
    const old = row(0, { worker: 2 });
    old.slotStart = new Date(NOW.getTime() - 8 * 86_400_000);
    // the old row is not drawn; the long silence after it is a not_recorded stretch, never a green bar
    expect(toBars([old], NOW, [...PARTS]).worker.some((b) => b.state === "operational" || b.state === "degraded" || b.state === "down")).toBe(false);
  });

  it("google bar: counts are summed over the whole 3 hours, not judged by the worst 5-minute slot", () => {
    // a 200-call burst containing 5 failures is operational; a slot of 3 failures in 6 calls is no verdict
    const burst = [row(0, { googleOk: 195, googleFailed: 5 })];
    expect(toBars(burst, NOW, ["google"]).google[55]!.state).toBe("operational");
    const tiny = [row(0, { googleOk: 3, googleFailed: 3 })];
    expect(toBars(tiny, NOW, ["google"]).google[55]!.state).toBe("no_data");
    // 100 calls over 4 slots, 95 failing: down for the bar
    const outage = [0, 1, 2, 3].map((n) => row(n, { googleOk: 1, googleFailed: 24 }));
    expect(toBars(outage, NOW, ["google"]).google[55]!.state).toBe("down");
    // many small slots each below the minimums but with enough calls in total are judged on the sum
    const spread = [0, 1, 2, 3, 4, 5, 6, 7].map((n) => row(n, { googleOk: 2, googleFailed: 2 }));
    expect(toBars(spread, NOW, ["google"]).google[55]!.state).toBe("down");
    expect(toBars([row(0)], NOW, ["google"]).google[55]!.state).toBe("no_data");
  });

  it("a not_recorded incident marks the overlapping bars not_recorded for the affected parts only", () => {
    // everything recorded, then 6 slots (30 min) of nothing at all, then recorded again
    const rows = [...[20, 19, 18, 17, 16, 15, 14, 13, 12, 11].map((n) => row(n)), ...[4, 3, 2, 1, 0].map((n) => row(n))];
    const b = toBars(rows, NOW, [...PARTS, "google"]);
    for (const p of PARTS) expect(b[p][55]!.state, p).toBe("not_recorded");
    expect(b.google[55]!.state).toBe("no_data");
    // a bar that already holds a degraded or down state keeps it
    const worse = rows.map((r) => (r.slotStart.getTime() === slotAgo(12).getTime() ? { ...r, worker: 2 as number } : r));
    expect(toBars(worse, NOW, [...PARTS]).worker[55]!.state).toBe("down");
    expect(toBars(worse, NOW, [...PARTS]).web[55]!.state).toBe("not_recorded");
  });

  it("web not recorded marks only the web bar", () => {
    const rows = Array.from({ length: 12 }, (_, i) => row(11 - i, i >= 4 && i < 9 ? { web: null } : {}));
    const b = toBars(rows, NOW, [...PARTS]);
    expect(b.web[55]!.state).toBe("not_recorded");
    expect(b.worker[55]!.state).toBe("operational");
  });

  it("canary: slotAgo is what the other tests think it is", () => {
    expect(slotAgo(0).toISOString()).toBe("2026-11-13T10:20:00.000Z");
  });
});

describe("googleSlotState", () => {
  it("needs at least 20 calls and 10 failures for a bad verdict, and at least 20 calls for any verdict", () => {
    expect(googleSlotState(0, 0)).toBeNull();
    expect(googleSlotState(3, 3)).toBeNull(); // 3 failures out of 6 calls: no verdict
    expect(googleSlotState(1, 18)).toBeNull(); // 19 calls
    expect(googleSlotState(0, 20)).toBe(2);
    expect(googleSlotState(10, 10)).toBe(2); // 50 percent, exactly the minimums
    expect(googleSlotState(11, 9)).toBe(0); // 9 failures never change the colour
    expect(googleSlotState(190, 10)).toBe(0); // 5 percent
    expect(googleSlotState(180, 20)).toBe(1); // exactly 10 percent
    expect(googleSlotState(100, 2)).toBe(0);
  });
});
