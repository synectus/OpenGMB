import { describe, expect, it, vi } from "vitest";
import {
  STATUS_CACHE_MS,
  WORKER_STALE_MS,
  createStatusCache,
  toPublicStatus,
  workerState,
} from "./service-status";

const now = new Date("2026-10-20T12:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);
const part = (s: ReturnType<typeof toPublicStatus>, k: string) => s.parts.find((p) => p.key === k)!.state;

describe("worker state", () => {
  it("canary: a heartbeat a minute ago is running, one a day ago is delayed, none is not reporting", () => {
    expect(workerState(ago(60_000), now)).toBe("up");
    expect(workerState(ago(10 * 60_000), now)).toBe("delayed");
    expect(workerState(ago(24 * 3600_000), now)).toBe("down");
    expect(workerState(null, now)).toBe("unknown");
  });
  it("the edge: exactly the limit is still running, one second more is delayed", () => {
    expect(workerState(ago(WORKER_STALE_MS), now)).toBe("up");
    expect(workerState(ago(WORKER_STALE_MS + 1000), now)).toBe("delayed");
  });
});

describe("toPublicStatus", () => {
  it("all well", () => {
    const s = toPublicStatus({ databaseUp: true, workerLastActivityAt: ago(1000) }, now);
    expect(s.parts.map((p) => p.key)).toEqual(["web", "worker", "database"]);
    expect(s.parts.map((p) => p.state)).toEqual(["up", "up", "up"]);
    expect(s.overall).toBe("ok");
  });
  it("a late worker is degraded, not down", () => {
    const s = toPublicStatus({ databaseUp: true, workerLastActivityAt: ago(WORKER_STALE_MS * 2) }, now);
    expect(part(s, "worker")).toBe("delayed");
    expect(s.overall).toBe("degraded");
  });
  it("an unreachable database is down, and the worker is not guessed", () => {
    const s = toPublicStatus(null, now);
    expect(part(s, "database")).toBe("down");
    expect(part(s, "worker")).toBe("unknown");
    expect(s.overall).toBe("down");
  });
  it("carries nothing but keys, labels, states, bars, incidents and the check time", () => {
    const s = toPublicStatus({ databaseUp: true, workerLastActivityAt: ago(5) }, now);
    expect(Object.keys(s).sort()).toEqual(["checkedAt", "history", "incidents", "overall", "parts"]);
    for (const p of s.parts) expect(Object.keys(p).sort()).toEqual(["bars", "key", "label", "state", "upstream"]);
  });
  it("with no history every bar is no data, never 'running normally'", () => {
    const s = toPublicStatus({ databaseUp: true, workerLastActivityAt: ago(1000) }, now);
    for (const p of s.parts) {
      expect(p.bars).toHaveLength(56);
      expect(p.bars.every((b) => b.state === "no_data")).toBe(true);
    }
    expect(s.incidents).toEqual([]);
  });
  it("the Google row exists only in live mode, is upstream, and does not change the overall state", () => {
    const sig = { databaseUp: true, workerLastActivityAt: ago(1000) };
    expect(toPublicStatus(sig, now, { rows: [], googleLive: false }).parts.map((p) => p.key)).toEqual(["web", "worker", "database"]);
    const rows = [0, 1, 2].map((i) => ({
      slotStart: new Date(Math.floor(now.getTime() / 300_000) * 300_000 - i * 300_000),
      web: 0, worker: 0, database: 0, googleOk: 1, googleFailed: 24,
    }));
    const s = toPublicStatus(sig, now, { rows, googleLive: true });
    const g = s.parts.find((p) => p.key === "google")!;
    expect(g.upstream).toBe(true);
    expect(g.state).toBe("down");
    expect(s.overall).toBe("ok");
  });
  it("history is none, partial or full: only 90 days of samples may say 'no incidents in 90 days'", () => {
    const sig = { databaseUp: true, workerLastActivityAt: ago(1000) };
    const row = (daysAgo: number) => ({ slotStart: new Date(now.getTime() - daysAgo * 86_400_000), web: 0, worker: 0, database: 0, googleOk: 0, googleFailed: 0 });
    expect(toPublicStatus(sig, now).history).toBe("none");
    expect(toPublicStatus(sig, now, { rows: [row(0)], googleLive: false }).history).toBe("partial");
    expect(toPublicStatus(sig, now, { rows: [row(8), row(0)], googleLive: false }).history).toBe("partial");
    // the read goes back 90 days plus one slot, so the oldest row of a 90-day history is a little under or over 90 days old
    expect(toPublicStatus(sig, now, { rows: [row(90 - 4 / 1440), row(0)], googleLive: false }).history).toBe("full");
    expect(toPublicStatus(sig, now, { rows: [row(89), row(0)], googleLive: false }).history).toBe("partial");
  });
  it("Google's badge sums the last 30 minutes and needs the minimums: a few timeouts give no data", () => {
    const sig = { databaseUp: true, workerLastActivityAt: ago(1000) };
    const at = (i: number, ok: number, failed: number) => ({ slotStart: new Date(Math.floor(now.getTime() / 300_000) * 300_000 - i * 300_000), web: 0, worker: 0, database: 0, googleOk: ok, googleFailed: failed });
    const few = toPublicStatus(sig, now, { rows: [at(0, 0, 4), at(1, 0, 4)], googleLive: true });
    expect(few.parts.find((p) => p.key === "google")!.state).toBe("unknown");
    // six slots, none enough alone (3 calls each), 18 failing calls: still under 20 calls in total: no verdict
    const small = [0, 1, 2, 3, 4, 5].map((i) => at(i, 0, 3));
    expect(toPublicStatus(sig, now, { rows: small, googleLive: true }).parts.find((p) => p.key === "google")!.state).toBe("unknown");
    const spread = [0, 1, 2, 3, 4, 5].map((i) => at(i, 1, 3));
    expect(toPublicStatus(sig, now, { rows: spread, googleLive: true }).parts.find((p) => p.key === "google")!.state).toBe("down");
    // 40 minutes ago does not count
    expect(toPublicStatus(sig, now, { rows: [at(8, 0, 40)], googleLive: true }).parts.find((p) => p.key === "google")!.state).toBe("unknown");
  });
  it("a failed HISTORY read alone does not make the database look down", () => {
    const s = toPublicStatus({ databaseUp: true, workerLastActivityAt: ago(1000) }, now, { rows: null, googleLive: false });
    expect(part(s, "database")).toBe("up");
    expect(s.history).toBe("unreadable");
    expect(s.parts.every((p) => p.bars.every((b) => b.state === "no_data"))).toBe(true);
    expect(s.incidents).toEqual([]);
  });
  it("with live Google mode but no answers yet, Google reads as no data", () => {
    const s = toPublicStatus({ databaseUp: true, workerLastActivityAt: ago(1000) }, now, { rows: [], googleLive: true });
    expect(s.parts.find((p) => p.key === "google")!.state).toBe("unknown");
  });
});

describe("createStatusCache", () => {
  const signals = { databaseUp: true, workerLastActivityAt: null };
  it("canary: ten callers in one window cause one read", async () => {
    const read = vi.fn(async () => ({ signals, rows: [] }));
    let t = 1_000_000;
    const get = createStatusCache(read, STATUS_CACHE_MS, () => t);
    await Promise.all(Array.from({ length: 10 }, () => get()));
    t += STATUS_CACHE_MS - 1;
    await get();
    expect(read).toHaveBeenCalledTimes(1);
    t += 2;
    await get();
    expect(read).toHaveBeenCalledTimes(2);
  });
  it("a history read that fails on its own keeps the signals: database up, history unreadable", async () => {
    const read = vi.fn(async () => ({ signals: { databaseUp: true, workerLastActivityAt: null }, rows: null }));
    const s = await createStatusCache(read, STATUS_CACHE_MS, () => 5)();
    expect(part(s, "database")).toBe("up");
    expect(s.history).toBe("unreadable");
  });
  it("a failing read becomes 'database down' without leaking the error, and is cached too", async () => {
    const read = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED 10.0.0.5:5432 password=hunter2");
    });
    const get = createStatusCache(read, STATUS_CACHE_MS, () => 5);
    const s = await get();
    await get();
    expect(part(s, "database")).toBe("down");
    expect(JSON.stringify(s)).not.toMatch(/ECONNREFUSED|hunter2|10\.0\.0\.5/);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
