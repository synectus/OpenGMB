import { inspect } from "node:util";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

/**
 * FX12: a failed query's error carries every bound value (`params: <token>`) in its message, its stack and, on the driver's error, in
 * `parameters` / `args`; PostgresError.detail prints whole rows (`Failing row contains (...)`, `Key (token)=(...)`); and
 * `console.error("...", e)` prints all of it to stdout and the log shipper. One place fixes every one of those call sites: how these
 * errors are INSPECTED shows the SQL, the reason and the frames, never the values. The properties themselves are untouched, so code that
 * reads `err.params` still works. The redacted copy is handed to whatever inspect function the base Error class has at that moment
 * (Next.js installs one that source-maps server errors), so Next's own formatting still applies.
 */
const VALUE_FIELDS = ["parameters", "args", "params", "internal_query", "where"];
const redactText = (text: string): string =>
  text
    .replace(/\nparams:[\s\S]*?(?=\n\s+at |$)/, "\nparams: <redacted>")
    .replace(/Failing row contains[\s\S]*?(?=\n\s+at |$)/g, "Failing row contains <redacted>")
    .replace(/\bKey \(([^)]{1,100})\)=\(.*\)/g, "Key ($1)=(<redacted>)")
    // Postgres echoes the rejected literal after `: ` in many messages (uuid, enum, timestamp, array, out-of-range): any quoted text there is a value.
    // Greedy to the last quote on the line: Postgres does not escape quotes inside the echoed value (`: "{"token":"..."}"`).
    .replace(/(: )"[^\n]*"/g, '$1"<redacted>"')
    .replace(/\bToken "[^"\n]*" is invalid/g, 'Token "<redacted>" is invalid');

function safeError(err: Error, depth = 0): Error {
  const copy = Object.create(Object.getPrototypeOf(err)) as Error;
  const own = Object.getOwnPropertyDescriptors(err);
  for (const k of VALUE_FIELDS) if (own[k]) own[k] = { value: "<redacted>", enumerable: own[k]!.enumerable, writable: true, configurable: true };
  const message = (err as unknown as Record<string, unknown>).message;
  if (own.message && typeof message === "string") own.message = { value: redactText(message), enumerable: own.message.enumerable, writable: true, configurable: true };
  // detail names the offending values (`Key (token)=(...)`, `Token "..." is invalid`, `Failing row contains (...)`): only the column names stay.
  const detail = (err as unknown as Record<string, unknown>).detail;
  if (own.detail && typeof detail === "string") {
    const key = /^Key \(([^)]{1,100})\)=/.exec(detail);
    own.detail = { value: key ? `Key (${key[1]})=(<redacted>)` : "<redacted>", enumerable: own.detail.enumerable, writable: true, configurable: true };
  }
  // On Node 22 `stack` is an accessor: read it from the original and store the redacted text as a plain value.
  if (typeof err.stack === "string") own.stack = { value: redactText(err.stack), enumerable: false, writable: true, configurable: true };
  if (own.cause && "value" in own.cause && own.cause.value instanceof Error && depth < 5) own.cause = { ...own.cause, value: safeError(own.cause.value, depth + 1) };
  Object.defineProperties(copy, own);
  return copy;
}

const INSPECT = inspect.custom;
for (const proto of [DrizzleQueryError.prototype, postgres.PostgresError.prototype] as unknown as Record<symbol, unknown>[]) {
  proto[INSPECT] = function (this: Error, depth: number, options: object, inspectFn: typeof inspect) {
    const copy = safeError(this);
    // Own and undefined: nothing that inspects the copy (Next's hook, a test's hook, util.inspect itself) can land back in this function.
    Object.defineProperty(copy, INSPECT, { value: undefined, enumerable: false, configurable: true });
    // The base Error's inspect (Next's source-mapping one when installed) formats the redacted copy; without one, the plain inspect does.
    const base = (Error.prototype as unknown as Record<symbol, unknown>)[INSPECT] as ((this: Error, d: number, o: object, i: typeof inspect) => string) | undefined;
    if (typeof base === "function") return base.call(copy, depth, options, inspectFn ?? inspect);
    return inspect(copy, options as never);
  };
}

export function createDb(url: string) {
  const sql = postgres(url);
  const db = drizzle(sql, { schema });
  return { db, sql };
}

export type Db = ReturnType<typeof createDb>["db"];
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
