import { describe, expect, it } from "vitest";
import { toIncidents } from "./incidents";
import { NOW, row, slotAgo } from "./fixtures";

const PARTS = ["web", "worker", "database"] as const;
/** Contiguous healthy rows for slots a..b ago (a >= b), with per-slot overrides. */
const fill = (a: number, b: number, over: Record<number, Parameters<typeof row>[1]> = {}) =>
  Array.from({ length: a - b + 1 }, (_, i) => row(a - i, over[a - i]));
const inc = (rows: ReturnType<typeof row>[], parts: ("web" | "worker" | "database" | "google")[] = [...PARTS]) =>
  toIncidents(rows, NOW, parts);

describe("toIncidents", () => {
  it("three consecutive degraded worker slots give one incident with a start and an end", () => {
    const rows = fill(20, 0, { 9: { worker: 1 }, 8: { worker: 1 }, 7: { worker: 1 } });
    const out = inc(rows);
    expect(out).toEqual([
      {
        part: "worker",
        upstream: false,
        state: "degraded",
        start: slotAgo(9).toISOString(),
        end: slotAgo(6).toISOString(),
      },
    ]);
  });

  it("a single bad slot gives none", () => {
    expect(inc(fill(5, 0, { 4: { worker: 2 } }))).toEqual([]);
  });

  it("bad, missing, bad merges into one; bad, ok, bad does not", () => {
    const merged = inc(fill(9, 0, { 8: { worker: 1 }, 7: { worker: null }, 6: { worker: 2 } }));
    expect(merged).toHaveLength(1);
    expect(merged[0]!.state).toBe("down");
    const split = inc(fill(9, 0, { 8: { worker: 1 }, 6: { worker: 2 } }));
    expect(split).toEqual([]);
  });

  it("an ongoing incident has end null", () => {
    const out = inc([...fill(6, 2), row(1, { worker: 1 }), row(0, { worker: 1 })]);
    expect(out).toHaveLength(1);
    expect(out[0]!.end).toBeNull();
  });

  it("three slots with no row at all after the first sample is a not_recorded incident for all", () => {
    const rows = [...fill(12, 11), ...fill(6, 0)];
    const out = inc(rows);
    expect(out).toEqual([
      { part: "all", upstream: false, state: "not_recorded", start: slotAgo(10).toISOString(), end: slotAgo(6).toISOString() },
    ]);
  });

  it("two missing slots are not enough", () => {
    expect(inc([...fill(5, 4), ...fill(1, 0)])).toEqual([]);
  });

  it("before the first sample there is nothing, and no rows at all gives nothing", () => {
    expect(inc([])).toEqual([]);
    expect(inc([row(0)])).toEqual([]);
  });

  it("an unobserved stretch that reaches now is ongoing", () => {
    const out = inc([row(12), row(11)]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ part: "all", state: "not_recorded", end: null });
  });

  it("worker rows with web null for three slots give a not_recorded incident for web", () => {
    const rows = fill(8, 0, { 7: { web: null }, 6: { web: null }, 5: { web: null } });
    const out = inc(rows);
    expect(out).toEqual([
      { part: "web", upstream: false, state: "not_recorded", start: slotAgo(7).toISOString(), end: slotAgo(4).toISOString() },
    ]);
  });

  it("google incidents are marked upstream, need 3 bad slots in a row, and only appear when google is asked for", () => {
    const bad = (n: number) => row(n, { googleOk: 1, googleFailed: 24 });
    const rows = [...fill(7, 7), bad(6), bad(5), bad(4), bad(3), ...fill(2, 0)];
    expect(inc(rows)).toEqual([]);
    const g = inc(rows, ["google"]);
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ part: "google", upstream: true, state: "down" });
    // two bad slots are not enough for Google (they are for our own parts)
    expect(inc([...fill(7, 7), bad(6), bad(5), ...fill(4, 0)], ["google"])).toEqual([]);
  });

  it("quiet hours with a few timeouts give no verdict and no incident", () => {
    const quiet = (n: number) => row(n, { googleOk: 0, googleFailed: 4 });
    expect(inc([...fill(9, 8), quiet(7), quiet(6), quiet(5), quiet(4), ...fill(3, 0)], ["google"])).toEqual([]);
  });

  it("a real outage (95 percent of 100 calls failing for 20 minutes) is one upstream incident", () => {
    const bad = (n: number) => row(n, { googleOk: 1, googleFailed: 24 });
    const out = inc([...fill(9, 8), bad(7), bad(6), bad(5), bad(4), ...fill(3, 0)], ["google"]);
    expect(out).toEqual([{ part: "google", upstream: true, state: "down", start: slotAgo(7).toISOString(), end: slotAgo(3).toISOString() }]);
  });

  it("drops incidents older than 90 days and lists newest first", () => {
    const old = (ms: number, extra = {}) => ({ ...row(0, extra), slotStart: new Date(NOW.getTime() - ms) });
    const day = 86_400_000;
    const rows = [
      old(100 * day), old(100 * day - 300_000, { worker: 1 }), old(100 * day - 600_000, { worker: 1 }), old(100 * day - 900_000),
      old(50 * day), old(50 * day - 300_000, { worker: 1 }), old(50 * day - 600_000, { worker: 1 }), old(50 * day - 900_000),
      old(10 * day), old(10 * day - 300_000, { web: 2 }), old(10 * day - 600_000, { web: 2 }), old(10 * day - 900_000),
      row(0),
    ];
    const out = inc(rows).filter((i) => i.state !== "not_recorded");
    expect(out.map((i) => i.part)).toEqual(["web", "worker"]);
  });
});
