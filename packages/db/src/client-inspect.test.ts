import { createRequire } from "node:module";
import { inspect } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql as dsql } from "drizzle-orm";
import { DrizzleQueryError } from "drizzle-orm/errors";
import postgres from "postgres";
import { createDb } from "./client";

const { db, sql } = createDb(process.env.DATABASE_URL_TEST!);
const SECRET = "tok-PRIVATEvalue0123456789abcdef";
const OTHER = "ciph-PRIVATErow-0123456789abcdef";
const fail = (q: ReturnType<typeof dsql>) => db.execute(q).then(() => null, (e: unknown) => e as Error);

beforeAll(async () => {
  await sql`drop table if exists fx12_probe`;
  await sql`create table fx12_probe (id serial primary key, token text not null unique, secret_blob text not null)`;
});
afterAll(async () => {
  await sql`drop table if exists fx12_probe`;
  await sql.end();
});

describe("FX12: a failed query never prints its bound values or row contents", () => {
  it("shows the SQL, the reason and OUR frames, not the parameter", async () => {
    const err = await fail(dsql`select * from fx12_no_such_table where token = ${SECRET}`);
    expect(err).toBeInstanceOf(Error);
    const printed = inspect(err, { depth: 6 });
    expect(printed).not.toContain(SECRET);
    expect(printed).toContain("Failed query: select * from fx12_no_such_table where token = $1");
    expect(printed).toMatch(/relation "fx12_no_such_table" does not exist/);
    expect(printed).toMatch(/\n\s+at /); // the frames survive (on Node 22 `stack` is an accessor and must be copied as text)
    expect(printed).toContain("client-inspect.test.ts");
    expect(String(err!.message)).toContain(SECRET); // the data itself is untouched: only how it is printed changes
    expect(inspect({ wrapped: new Error("outer", { cause: err }) }, { depth: 8 })).not.toContain(SECRET);
  });

  it("a not-null violation does not print the failing row (tokens, ciphertext)", async () => {
    const err = await fail(dsql`insert into fx12_probe (token, secret_blob) values (${SECRET}, null)`);
    const cause = (err as unknown as { cause: { detail?: string } }).cause;
    expect(cause.detail).toContain(SECRET); // really there on the raw error: the test would otherwise prove nothing
    const printed = inspect(err, { depth: 8 });
    expect(printed).not.toContain(SECRET);
    expect(printed).toContain("violates not-null constraint");
    expect(printed).toMatch(/\n\s+at /);
  });

  it("a unique violation does not print the key value", async () => {
    await sql`insert into fx12_probe (token, secret_blob) values (${SECRET}, ${OTHER})`;
    const err = await fail(dsql`insert into fx12_probe (token, secret_blob) values (${SECRET}, ${OTHER})`);
    const cause = (err as unknown as { cause: { detail?: string } }).cause;
    expect(cause.detail).toContain(SECRET);
    const printed = inspect(err, { depth: 8 });
    expect(printed).not.toContain(SECRET);
    expect(printed).not.toContain(OTHER);
    expect(printed).toContain("duplicate key value violates unique constraint");
  });

  it("an invalid-input message does not echo the value", async () => {
    const err = await fail(dsql`select ${SECRET}::int`);
    expect(inspect(err, { depth: 8 })).not.toContain(SECRET);
  });

  it("Next.js's own error inspect (source mapping) still runs on the redacted copy", async () => {
    const require = createRequire(import.meta.url);
    const nextPath = require.resolve("next/dist/server/node-environment-extensions/error-inspect.js", { paths: [new URL("../../../apps/web/", import.meta.url).pathname] });
    (globalThis as Record<string, unknown>).AsyncLocalStorage ??= (await import("node:async_hooks")).AsyncLocalStorage; // what the Next server provides
    require(nextPath); // installs Error.prototype[inspect.custom], as the Next server does at start
    const base = (Error.prototype as unknown as Record<symbol, (...a: unknown[]) => string>)[inspect.custom]!;
    expect(typeof base).toBe("function");
    let calls = 0;
    (Error.prototype as unknown as Record<symbol, unknown>)[inspect.custom] = function (this: Error, ...a: unknown[]) {
      calls++;
      return base.apply(this, a);
    };
    try {
      const err = await fail(dsql`select * from fx12_no_such_table where token = ${SECRET}`);
      const printed = inspect(err, { depth: 6 });
      expect(calls).toBeGreaterThan(0); // Next's function formatted our copy
      expect(printed).not.toContain(SECRET);
      expect(printed).toMatch(/\n\s+at /);
    } finally {
      (Error.prototype as unknown as Record<symbol, unknown>)[inspect.custom] = base;
    }
  });

  // Every shape in which Postgres echoes a value: built by hand because several need data a test table cannot easily produce.
  const mk = (fields: Record<string, unknown>) => {
    const pg = new postgres.PostgresError({ severity: "ERROR", ...fields } as never);
    Object.defineProperties(pg, { query: { value: "select $1" }, parameters: { value: [SECRET] }, args: { value: [SECRET] } });
    return new DrizzleQueryError("select * from t where x = $1", [SECRET], pg);
  };
  const shapes: Record<string, Record<string, unknown>> = {
    enum: { code: "22P02", message: `invalid input value for enum review_status: "${SECRET}"` },
    json: { code: "22P02", message: "invalid input syntax for type json", detail: `Token "${SECRET}" is invalid.`, where: `JSON data, line 1: ${SECRET}` },
    uuid: { code: "22P02", message: `invalid input syntax for type uuid: "${SECRET}"` },
    quotedValue: { code: "22P02", message: `invalid input syntax for type uuid: "{"token":"${SECRET}"}"` },
    timestamp: { code: "22007", message: `invalid input syntax for type timestamp with time zone: "${SECRET}"` },
    range: { code: "22008", message: `date/time field value out of range: "${SECRET}"` },
    array: { code: "22P02", message: `malformed array literal: "${SECRET}"`, detail: `Array value must start with "{" or dimension information.` },
    check: { code: "23514", message: 'new row for relation "t" violates check constraint "c"', detail: `Failing row contains (1, ${SECRET}).` },
    fk: { code: "23503", message: 'insert or update on table "t" violates foreign key constraint "f"', detail: `Key (token)=(${SECRET}) is not present in table "u".` },
  };
  for (const [name, fields] of Object.entries(shapes)) {
    it(`Postgres echo shape "${name}" is not printed, and the reason and frames are`, () => {
      const printed = inspect(mk(fields), { depth: 8 });
      expect(printed).not.toContain(SECRET);
      expect(printed).toMatch(/\n\s+at .*client-inspect\.test\.ts/);
      if (name === "fk") expect(printed).toContain("Key (token)=(<redacted>)"); // the column name stays
      if (name === "check") expect(printed).toContain("violates check constraint");
    });
  }

  it("a base Error hook that inspects `this` itself cannot recurse into ours", () => {
    const base = (Error.prototype as unknown as Record<symbol, unknown>)[inspect.custom];
    let calls = 0;
    (Error.prototype as unknown as Record<symbol, unknown>)[inspect.custom] = function (this: Error, _d: number, o: object, i: typeof inspect) {
      if (++calls > 50) throw new Error("RECURSION");
      return i(this, { ...o, customInspect: true } as never);
    };
    try {
      expect(inspect(mk(shapes.uuid!), { depth: 8 })).not.toContain(SECRET);
      expect(calls).toBeLessThan(50);
    } finally {
      (Error.prototype as unknown as Record<symbol, unknown>)[inspect.custom] = base;
    }
  });
});
