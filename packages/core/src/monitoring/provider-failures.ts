import { and, eq, like, lt } from "drizzle-orm";
import { limitCounters, monitorState, type Db, type Tx } from "@opengmb/db";
import { claimLimitAlert } from "../limits/alerts";
import { bumpCounter, utcDayKey, utcHourKey } from "../limits/counters";
import { alertDelivery, sendAlert } from "./alert";
import { PROVIDERS } from "./provider-names";
import { sanitizeMessage } from "./sanitize";

export { PROVIDERS };
export type Provider = (typeof PROVIDERS)[number];
export type FailureKind = "auth" | "billing" | "rate_limit" | "server" | "network" | "other";
/** platform = our own key (alerts); customer = a customer's connection or own key (counted only). */
export type Payer = "platform" | "customer";
export type ProviderFailure = { provider: Provider; operation: string; status: number; payer: Payer; kind?: FailureKind };

const SCOPE = "provider_failure";
const SEP = "|";
const OPERATION = /^[a-z][a-z0-9_]{0,40}$/; // fixed names only: never a URL, a key or customer text

/** HTTP status (0 = no answer) to kind. Sources: the OBS1 plan's "Verified facts" table. */
export function classifyStatus(status: number): FailureKind {
  if (status === 0) return "network";
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "billing";
  if (status === 429) return "rate_limit";
  if (status >= 500) return "server";
  return "other";
}

/** DataForSEO body status_code (HTTP 200 answers). Null = not a failure we count. Source: docs.dataforseo.com/v3/appendix/errors. */
export function classifyDfsCode(code: number): FailureKind | null {
  if ([40100, 40104, 40201, 40207].includes(code)) return "auth";
  if ([40200, 40203, 40210].includes(code)) return "billing";
  if ([40202, 40209].includes(code)) return "rate_limit";
  if (code >= 50000 && code < 60000) return "server";
  return null;
}

type Full = Required<ProviderFailure>;
const kindKey = (f: Full) => [f.provider, f.operation, f.status, f.kind, f.payer].join(SEP);
const alertKey = (f: Full) => `${f.provider}:${f.kind}`; // one alert per provider and kind: a dead key fails on every operation
const ALERT_ROW_KEEP_MS = 2 * 24 * 3_600_000;
const alerts = (f: Full) => f.payer === "platform" && (f.kind === "auth" || f.kind === "billing");

const warnedHour = new Map<string, string>(); // provider|kind -> the UTC hour last warned about
function warnNotDeliverable(f: Full, now: Date): void {
  const hour = utcHourKey(now);
  const key = `${f.provider}|${f.kind}`;
  if (warnedHour.get(key) === hour) return;
  warnedHour.set(key, hour);
  console.warn(`[alert] ${f.provider} ${f.kind} failure not emailed: ALERT_EMAIL is unset`);
}

/** Counts one failure for its UTC day and, for a platform auth/billing failure, sends at most one alert per hour per kind. Never throws. */
export async function recordProviderFailure(
  db: Db,
  ev: ProviderFailure,
  deps: { now?: Date; alert?: (subject: string, text: string) => Promise<unknown>; purgeScope?: string } = {},
): Promise<void> {
  try {
    if (!OPERATION.test(ev.operation)) throw new Error("bad operation name");
    const f: Full = { ...ev, kind: ev.kind ?? classifyStatus(ev.status) };
    const now = deps.now ?? new Date();
    await bumpCounter(db, SCOPE, kindKey(f), utcDayKey(now));
    if (!alerts(f)) return;
    // Claim the hour only when an email can actually go out: without ALERT_EMAIL (or an email provider) the hour must stay free.
    if (!deps.alert && alertDelivery() !== "email") return warnNotDeliverable(f, now);
    // purgeScope is for tests only: it namespaces the claim rows so the purge below cannot reach another test file's rows on a shared database.
    const scope = deps.purgeScope ?? "";
    if (!(await claimLimitAlert(db, `provider:${scope}${alertKey(f)}`, utcHourKey(now), now))) return;
    // Housekeeping on the (at most hourly) claim path: these rows are only needed for the hour they name.
    await db
      .delete(monitorState)
      .where(and(like(monitorState.key, `limit_alert:provider:${scope}%`), lt(monitorState.updatedAt, new Date(now.getTime() - ALERT_ROW_KEEP_MS))));
    const what = f.status === 0 ? "could not be reached" : `answered HTTP ${f.status}`;
    await (deps.alert ?? sendAlert)(
      `${f.provider} is refusing our ${f.kind === "billing" ? "account (billing or quota)" : "credentials"}`,
      `${f.provider} (${f.operation}) ${what}. Every customer call to it fails until the key or account is fixed: Settings > Integrations.` +
        (f.provider === "resend" ? " This alert could not be emailed because email sending itself is failing." : "") +
        " Further repeats are not alerted for 1 hour.",
    );
  } catch (e) {
    console.error("[monitoring] could not record a provider failure", e instanceof Error ? sanitizeMessage(e.message) : e);
  }
}

// On globalThis: Next.js can load instrumentation (which configures this) and the app code (server actions, which report)
// as separate module instances, so a plain module variable would be null where the failures happen (same pattern as integrations.ts).
type Events = { db: Db | null; clock: (() => Date) | undefined; purgeScope: string | undefined };
const g = globalThis as { __syngmbProviderEvents?: Events };
const events = (): Events => (g.__syngmbProviderEvents ??= { db: null, clock: undefined, purgeScope: undefined });
const pending = new Set<Promise<void>>();

/** Boot: register the connection the fire-and-forget hook writes through. `now` and `purgeScope` are for tests (far-future days, a per-file claim namespace). */
export function configureProviderEvents(db: Db, opts: { now?: Date | (() => Date); purgeScope?: string } = {}): void {
  const e = events();
  e.db = db;
  e.purgeScope = opts.purgeScope;
  const n = opts.now;
  e.clock = n === undefined ? undefined : typeof n === "function" ? n : () => n;
}

/**
 * Fire-and-forget for call sites without a db handle. Writes on the root connection, so a rolled-back action keeps the count.
 * No re-entrancy flag: when the alert email itself fails through Resend, that failure is counted like any other and its alert
 * is already claimed for the hour (the claim is per provider and kind), so the chain ends there without any shared state
 * that interleaved async alerts could leave stuck.
 */
export function reportProviderFailure(ev: ProviderFailure): void {
  const { db, clock, purgeScope } = events();
  if (!db) return;
  const p = recordProviderFailure(db, ev, { now: clock?.(), purgeScope });
  pending.add(p);
  void p.finally(() => pending.delete(p));
}

/** Tests only: wait for in-flight reports. */
export async function flushProviderEvents(): Promise<void> {
  await Promise.all([...pending]);
}

export type ProviderAlertRow = { provider: string; kind: string; at: Date };

/**
 * The newest alert sent for each provider and kind. Read from the hourly claim rows in monitor_state (`limit_alert:provider:<provider>:<kind>:<UTC hour>`,
 * value = when it was sent), which the alert path purges after 2 days: so "last alert" covers the last 2 days. Parsed by structure; a row that does not
 * fit (another scope's, or a test namespace) is skipped, never guessed at.
 */
export async function lastProviderAlerts(db: Db | Tx): Promise<ProviderAlertRow[]> {
  const rows = await db.select({ key: monitorState.key, value: monitorState.value }).from(monitorState).where(like(monitorState.key, "limit_alert:provider:%"));
  const newest = new Map<string, ProviderAlertRow>();
  for (const r of rows) {
    const parts = r.key.slice("limit_alert:provider:".length).split(":");
    if (parts.length < 3) continue;
    const [provider, kind] = parts as [string, string];
    const at = new Date(r.value ?? "");
    if (!(PROVIDERS as readonly string[]).includes(provider) || Number.isNaN(at.getTime())) continue;
    const k = `${provider}:${kind}`;
    if (!newest.has(k) || newest.get(k)!.at < at) newest.set(k, { provider, kind, at });
  }
  return [...newest.values()].sort((a, b) => b.at.getTime() - a.at.getTime() || a.provider.localeCompare(b.provider));
}

export type ProviderFailureRow = { provider: string; operation: string; status: number; kind: string; payer: string; count: number };

/** The counted failures of one UTC day. Parses the kind string by structure and throws on a malformed row. */
export async function providerFailuresOn(db: Db | Tx, day: string): Promise<ProviderFailureRow[]> {
  const rows = await db
    .select({ kind: limitCounters.kind, count: limitCounters.count })
    .from(limitCounters)
    .where(and(eq(limitCounters.scope, SCOPE), eq(limitCounters.period, day)));
  return rows.map((r) => {
    const parts = r.kind.split(SEP);
    if (parts.length !== 5) throw new Error(`malformed provider_failure counter (${parts.length} fields)`);
    const [provider, operation, status, kind, payer] = parts as [string, string, string, string, string];
    return { provider, operation, status: Number(status), kind, payer, count: Number(r.count) };
  });
}
