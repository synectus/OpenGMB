import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, gte, lt, sql as dsql } from "drizzle-orm";
import { createDb, googleApiCalls, statusSamples, type Db } from "@opengmb/db";
import { GoogleApiError, GoogleRateLimitError } from "../google/errors";
import { ThrottledGoogleClient } from "../google/throttled-client";
import { MockGoogleClient } from "../google/mock-client";
import {
  flushGoogleOutcomes,
  pruneStatusSamples,
  readStatusRows,
  recordGoogleOutcome,
  recordStatusSample,
} from "./samples";
import { STATUS } from "../config/status";

const { db, sql } = createDb(process.env.DATABASE_URL_TEST!);
afterAll(() => sql.end());

// Fixed far-past days of our own, so this file never touches or counts rows another test file writes in real time.
const T0 = new Date("2003-03-03T10:02:30Z"); // slot 10:00
const SLOT0 = new Date("2003-03-03T10:00:00Z");
const mine = and(gte(statusSamples.slotStart, new Date("2003-01-01T00:00:00Z")), lt(statusSamples.slotStart, new Date("2004-01-01T00:00:00Z")));
const clean = () => db.delete(statusSamples).where(mine);
beforeEach(async () => {
  process.env.GOOGLE_BUSINESS_API_MODE = "live";
  await clean();
});
afterEach(() => {
  delete process.env.GOOGLE_BUSINESS_API_MODE;
});
afterAll(async () => {
  await clean();
  await db.delete(googleApiCalls).where(eq(googleApiCalls.day, "2003-03-03"));
});

const rowAt = async (slot: Date) => (await db.select().from(statusSamples).where(dsql`${statusSamples.slotStart} = ${slot.toISOString()}::timestamptz`))[0];

describe("recordStatusSample", () => {
  it("merges with greatest(): the worst state in the slot is kept, unobserved parts stay null", async () => {
    await recordStatusSample(db, { worker: 0 }, T0);
    await recordStatusSample(db, { worker: 1, web: 0 }, new Date(T0.getTime() + 60_000));
    let r = await rowAt(SLOT0);
    expect([r!.web, r!.worker, r!.database]).toEqual([0, 1, null]);
    await recordStatusSample(db, { worker: 0 }, new Date(T0.getTime() + 120_000));
    r = await rowAt(SLOT0);
    expect(r!.worker).toBe(1);
  });

  it("is one row per slot: a second slot is a second row", async () => {
    await recordStatusSample(db, { web: 0 }, T0);
    await recordStatusSample(db, { web: 0 }, new Date(T0.getTime() + STATUS.slotMs));
    expect(await db.select().from(statusSamples).where(mine)).toHaveLength(2);
  });
});

describe("recordGoogleOutcome", () => {
  it("buffers in memory and flushes one upsert: 2 ok and 1 failed give counters 2 and 1", async () => {
    recordGoogleOutcome(db, "ok", T0);
    recordGoogleOutcome(db, "ok", T0);
    recordGoogleOutcome(db, "failed", T0);
    expect(await rowAt(SLOT0)).toBeUndefined();
    await flushGoogleOutcomes(db);
    const r = await rowAt(SLOT0);
    expect([r!.googleOk, r!.googleFailed]).toEqual([2, 1]);
    // flushing again adds nothing, and a later batch adds on top
    await flushGoogleOutcomes(db);
    recordGoogleOutcome(db, "failed", T0);
    await flushGoogleOutcomes(db);
    expect((await rowAt(SLOT0))!.googleFailed).toBe(2);
  });

  it("writes nothing unless the server is in live Google mode", async () => {
    delete process.env.GOOGLE_BUSINESS_API_MODE;
    recordGoogleOutcome(db, "failed", T0);
    await flushGoogleOutcomes(db);
    expect(await rowAt(SLOT0)).toBeUndefined();
    process.env.GOOGLE_BUSINESS_API_MODE = "mock";
    recordGoogleOutcome(db, "failed", T0);
    await flushGoogleOutcomes(db);
    expect(await rowAt(SLOT0)).toBeUndefined();
  });

  it("canary: the same call in live mode does write", async () => {
    recordGoogleOutcome(db, "failed", T0);
    await flushGoogleOutcomes(db);
    expect((await rowAt(SLOT0))!.googleFailed).toBe(1);
  });
});

describe("the throttled client counts once per logical call", () => {
  const make = (fail: (n: number) => Error | null) => {
    const inner = new MockGoogleClient();
    let calls = 0;
    // A method no other test file asserts on: google_api_calls is shared, and this call counts into it (on the fake 2003 day).
    inner.batchGetCategories = async () => {
      calls++;
      const e = fail(calls);
      if (e) throw e;
      return { categories: [] };
    };
    return { c: new ThrottledGoogleClient(inner, db, { sleep: async () => {} }), calls: () => calls };
  };
  const run = async (f: () => Promise<unknown>) => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    try {
      await f().catch(() => undefined);
    } finally {
      vi.useRealTimers();
    }
    await flushGoogleOutcomes(db);
    return rowAt(SLOT0);
  };
  const call = (c: ThrottledGoogleClient) => c.batchGetCategories({ names: ["categories/gcid:x"] } as never);

  it("a call retried 3 times and still failing is ONE failed", async () => {
    const { c, calls } = make(() => new GoogleApiError(503, {}));
    const r = await run(() => call(c));
    expect(calls()).toBe(3);
    expect([r!.googleOk, r!.googleFailed]).toEqual([0, 1]);
  });
  it("a call that fails twice with 5xx and then succeeds is ONE ok", async () => {
    const { c, calls } = make((n) => (n < 3 ? new GoogleApiError(500, {}) : null));
    const r = await run(() => call(c));
    expect(calls()).toBe(3);
    expect([r!.googleOk, r!.googleFailed]).toEqual([1, 0]);
  });
  it("429 retries are not counted separately: a 429 then success is one ok", async () => {
    const { c } = make((n) => (n < 2 ? new GoogleRateLimitError(1) : null));
    const r = await run(() => call(c));
    expect([r!.googleOk, r!.googleFailed]).toEqual([1, 0]);
  });
  it("a plain success is one ok, and a 404 is one ok", async () => {
    const a = make(() => null);
    expect((await run(() => call(a.c)))!.googleOk).toBe(1);
    const b = make(() => new GoogleApiError(404, {}));
    expect((await run(() => call(b.c)))!.googleOk).toBe(2);
  });
  it("our own limits are not counted, and a failing counter can never fail the call", async () => {
    const { c } = make(() => new Error("not from Google"));
    const r = await run(() => call(c));
    expect(r).toBeUndefined();
  });
});

describe("pruneStatusSamples", () => {
  it("deletes only rows older than the retention", async () => {
    const now = new Date("2003-06-01T00:00:00Z");
    const old = new Date(now.getTime() - (STATUS.retentionDays * 86_400_000 + STATUS.slotMs));
    const edge = new Date(now.getTime() - STATUS.retentionDays * 86_400_000 + STATUS.slotMs);
    await recordStatusSample(db, { web: 0 }, old);
    await recordStatusSample(db, { web: 0 }, edge);
    await recordStatusSample(db, { web: 0 }, now);
    expect(await pruneStatusSamples(db, now)).toBe(1);
    expect(await db.select().from(statusSamples).where(mine)).toHaveLength(2);
  });
});

describe("pruneStatusSamples is bounded", () => {
  it("removes at most 288 rows per call", async () => {
    const now = new Date("2003-09-01T00:00:00Z");
    const oldest = now.getTime() - (STATUS.retentionDays + 3) * 86_400_000;
    for (let i = 0; i < 300; i++) await recordStatusSample(db, { web: 0 }, new Date(oldest + i * STATUS.slotMs));
    expect(await pruneStatusSamples(db, now)).toBe(288);
    expect(await pruneStatusSamples(db, now)).toBe(12);
    expect(await pruneStatusSamples(db, now)).toBe(0);
  });
});

describe("readStatusRows", () => {
  it("reads at most the incident window, oldest first", async () => {
    const now = new Date("2003-06-01T00:10:00Z");
    await recordStatusSample(db, { web: 0 }, new Date(now.getTime() - 100 * 86_400_000));
    await recordStatusSample(db, { web: 0 }, new Date(now.getTime() - 10 * 86_400_000));
    await recordStatusSample(db, { web: 1 }, now);
    const rows = (await readStatusRows(db, now)).filter((r) => r.slotStart.getUTCFullYear() === 2003);
    expect(rows.map((r) => r.web)).toEqual([0, 1]);
  });
});

describe("failures", () => {
  it("both writers swallow a database failure and resolve", async () => {
    const broken = new Proxy({}, { get: () => { throw new Error("db down"); } }) as unknown as Db;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(recordStatusSample(broken, { web: 0 }, T0)).resolves.toBeUndefined();
    recordGoogleOutcome(broken, "failed", T0);
    await expect(flushGoogleOutcomes(broken)).resolves.toBeUndefined();
    spy.mockRestore();
  });
});
