import { afterAll, describe, expect, it } from "vitest";
import { createDb } from "@opengmb/db";
import { readServiceSignals, readStatusRows } from "@opengmb/core";
import { createStatusCache } from "./service-status";

// Read-only proof for the public page and /api/status: the cost of one cache fill is a fixed number of SQL
// statements, and a second request inside the cache window runs none. Statements are counted where drizzle
// hands them to the postgres driver (sql.unsafe), so builders that never run are not counted.
const { db, sql } = createDb(process.env.DATABASE_URL_TEST!);
afterAll(() => sql.end());
let statements = 0;
const writes: string[] = [];
const unsafe = sql.unsafe.bind(sql);
sql.unsafe = ((q: string, ...rest: unknown[]) => {
  statements++;
  if (/^\s*(insert|update|delete)/i.test(q)) writes.push(q);
  return (unsafe as (...a: unknown[]) => unknown)(q, ...rest);
}) as typeof sql.unsafe;

describe("status cache", () => {
  it("canary: the counter counts a read and flags a write", async () => {
    statements = 0;
    writes.length = 0;
    await sql.unsafe("select 1");
    expect(statements).toBeGreaterThanOrEqual(1);
    await sql.unsafe("delete from status_samples where slot_start = '1999-01-01T00:00:00Z'");
    expect(writes).toHaveLength(1);
  });

  it("one fill is 3 statements, all reads; a second request in the window runs none", async () => {
    let t = 10_000_000;
    const get = createStatusCache(
      async () => ({ signals: await readServiceSignals(db), rows: await readStatusRows(db, new Date()) }),
      60_000,
      () => t,
    );
    statements = 0;
    writes.length = 0;
    await get();
    const fill = statements;
    expect(fill).toBe(3);
    t += 59_000;
    await Promise.all(Array.from({ length: 20 }, () => get()));
    expect(statements).toBe(fill);
    expect(writes).toEqual([]);
    t += 2_000;
    await get();
    expect(statements).toBe(fill * 2);
    expect(writes).toEqual([]);
  });
});
