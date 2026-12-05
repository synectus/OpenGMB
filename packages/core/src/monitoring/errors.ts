import { createHash } from "node:crypto";
import { desc, sql } from "drizzle-orm";
import { errorEvents, type Db, type Tx } from "@opengmb/db";
import { MONITORING } from "../config/monitoring";
import { sendAlert } from "./alert";
import { capMessage, scrubCredentials, scrubDeep, scrubUrl } from "./credential-scrub";
import { GROUP_FRAMES, groupParts, isBundledPath, sanitizeMessage } from "./sanitize";

export { sanitizeMessage, scrubDeep };

export type ErrorSource = "web" | "worker" | "mcp";
/** One link of an error's `cause` chain. */
export type ErrorCause = { name: string; message: string; stack?: string; code?: string | number };

/**
 * FX12 (owner decision, 2026-11-27): everything an error report needs to be debugged, as it happened. The real message, the cause chain, the
 * stack, where (route, action, url, job), who (user id and email, org id and name, workspace and location ids) and the call's input.
 * Credentials are removed later, by the one scrubber, on every path out (tracker, stored row, alert email).
 */
export type ErrorInfo = {
  name: string;
  message: string;
  stack?: string;
  causes?: ErrorCause[];
  code?: string | number;
  status?: number;
  /** OBS2: machine fields of a typed refusal (see ErrorReason). */
  reason?: string;
  permission?: string;
  resource?: string;
  /** Where it happened. `route` is the Next route pattern (`/reviews/[id]`); `url` is the concrete request URL with its query string. */
  route?: string;
  url?: string;
  method?: string;
  action?: string;
  surface?: string;
  /** The action's raw input. */
  input?: unknown;
  orgId?: string;
  orgName?: string;
  userId?: string;
  userEmail?: string;
  workspaceId?: string;
  locationId?: string;
  /** Worker errors: the pg-boss queue name and the job's data. */
  jobName?: string;
  jobData?: unknown;
};

const MAX_CONTEXT = 300;

type ErrorForwarder = (source: ErrorSource, info: ErrorInfo) => void;
let forwarder: ErrorForwarder | null = null;
/** OBS1: one extra consumer of every error `recordError` sees (the Sentry SDK). Null removes it. */
export function setErrorForwarder(fn: ErrorForwarder | null): void {
  forwarder = fn;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * OPS3: which records a failed job was about, as `locationId=<uuid>` pairs: the top-level keys ending in `Id` whose value is a uuid.
 * This stays ids only because the admin MCP matches an error to an organization by them (`parseErrorContext`); the job's full data
 * goes to the error tracker (FX12). Null when there is nothing to keep.
 */
export function jobContext(data: unknown): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const parts = Object.entries(data as Record<string, unknown>)
    .filter(([k, v]) => /^[a-z][A-Za-z]{0,40}Id$/.test(k) && typeof v === "string" && UUID.test(v))
    .map(([k, v]) => `${k}=${v}`);
  return parts.length ? parts.join(", ").slice(0, MAX_CONTEXT) : null;
}

/** Forwards an error to the error tracker only (no `error_events` row, no email). For failures a surface turns into a normal response. */
export function forwardError(source: ErrorSource, info: ErrorInfo): void {
  try {
    forwarder?.(source, info);
  } catch (e) {
    console.error("[monitoring] error forwarder failed", e instanceof Error ? sanitizeMessage(e.message) : e);
  }
}

const OBS_STRING_FIELDS = ["route", "url", "method", "action", "surface", "orgId", "orgName", "userId", "userEmail", "workspaceId", "locationId", "jobName"] as const;

/**
 * The Error handed to the SDK for an ErrorInfo: same class name, message and stack, the cause chain rebuilt, and the machine fields
 * (code, status, reason, permission, resource) as properties. `obs` carries everything else about where and who (route, url, action
 * and its input, ids, names, job data); the tracker's `scrubEvent` reads it and puts it on the event.
 */
export function errorFromInfo(info: ErrorInfo): Error {
  let cause: Error | undefined;
  for (const c of [...(info.causes ?? [])].reverse()) {
    const err = new Error(c.message, cause ? { cause } : undefined);
    err.name = c.name;
    if (c.stack) err.stack = c.stack;
    cause = err;
  }
  const e = new Error(info.message, cause ? { cause } : undefined);
  e.name = info.name;
  if (info.stack) e.stack = info.stack;
  const obs: Record<string, unknown> = {};
  for (const k of OBS_STRING_FIELDS) if (info[k]) obs[k] = info[k];
  if (info.input !== undefined) obs.input = info.input;
  if (info.jobData !== undefined) obs.jobData = info.jobData;
  Object.assign(e, { code: info.code, status: info.status, reason: info.reason, permission: info.permission, resource: info.resource, obs });
  return e;
}

/**
 * The top frames inside our own source as `file:function`, without line numbers, so the same bug keeps one fingerprint and another
 * function in the same file does not share it. Bundler output is left out (`bundled`): its chunk file names change with every deploy and its
 * function names are minified, so for those errors the fingerprint uses the route, action or job instead.
 */
function framesFrom(stack: string | undefined): { frames: string[]; bundled: boolean } {
  const frames: string[] = [];
  let bundled = false;
  for (const l of (stack ?? "").split("\n").slice(1)) {
    // A real frame line starts with `at ` and names a file path; a message line that happens to contain "at ", `at async Promise.all (index 3)` and native frames are not frames.
    if (!/^\s*at /.test(l) || l.includes("node:")) continue;
    const m = /^\s*at (?:async )?(?:(.*?) \()?(.*?)(?::\d+){0,2}\)?$/.exec(l);
    const where = m?.[2] ?? "";
    if (!/[\\/]|^file:/.test(where) || /^Promise\./.test(m?.[1] ?? "")) continue;
    if (isBundledPath(where)) {
      bundled = true; // checked before node_modules: a chunk can be named after a package (`node_modules__pnpm_<hash>._.js`)
      continue;
    }
    if (where.includes("node_modules")) continue;
    if (frames.length < GROUP_FRAMES) frames.push(`${where.replace(/^.*[\\/]/, "").replace(/[?#].*$/, "")}:${m?.[1] ?? ""}`);
  }
  return { frames, bundled };
}

/** Same bug, same fingerprint: ids and long numbers in the message do not count, an HTTP status does, and the top three frames of our own code do. */
export function fingerprintOf(source: ErrorSource, info: ErrorInfo): string {
  const { frames, bundled } = framesFrom(info.stack);
  // Bundled code has no stable frames: the route, action or job (the same on every deploy) says where instead.
  const where = bundled ? `${info.route ?? ""}~${info.action ?? ""}~${info.jobName ?? ""}` : "";
  return createHash("sha256")
    // A failed query's cause code (unique violation vs timeout) is a different issue on the same SQL.
    .update(`${source}|${groupParts(info.name, info.message, frames).join("|")}|${(info.causes ?? []).map((c) => c.code ?? "").join(",")}|${where}`)
    .digest("hex")
    .slice(0, 16);
}

const OBS_FIELDS = ["reason", "permission", "resource"] as const;
const CTX_FIELDS = ["action", "surface", "orgId", "orgName", "userId", "userEmail", "workspaceId", "locationId", "url", "method"] as const;
const MAX_CAUSES = 5;

function causesOf(e: Error): ErrorCause[] {
  const out: ErrorCause[] = [];
  let cur: unknown = (e as { cause?: unknown }).cause;
  while (cur !== undefined && cur !== null && out.length < MAX_CAUSES) {
    if (cur instanceof Error) {
      const code = (cur as { code?: unknown }).code;
      out.push({ name: cur.name, message: cur.message, ...(cur.stack ? { stack: cur.stack } : {}), ...(typeof code === "string" || typeof code === "number" ? { code } : {}) });
      cur = (cur as { cause?: unknown }).cause;
    } else {
      out.push({ name: "NonError", message: typeof cur === "string" ? cur : safeJson(cur) });
      break;
    }
  }
  return out;
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

export function toErrorInfo(e: unknown): ErrorInfo {
  if (e instanceof Error) {
    const { code, status, obs } = e as { code?: unknown; status?: unknown; obs?: Record<string, unknown> };
    const extra: Record<string, unknown> = {};
    for (const k of OBS_FIELDS) {
      const v = (e as unknown as Record<string, unknown>)[k];
      if (typeof v === "string") extra[k] = v;
    }
    for (const k of CTX_FIELDS) if (typeof obs?.[k] === "string") extra[k] = obs[k];
    // The raw input is carried as is and scrubbed once, in scrubEvent, when the report is built (nothing else reads it).
    if (obs?.input !== undefined) extra.input = obs.input;
    const causes = causesOf(e);
    return {
      name: e.name,
      message: e.message,
      stack: e.stack,
      ...(causes.length ? { causes } : {}),
      ...(typeof code === "string" || typeof code === "number" ? { code } : {}),
      ...(typeof status === "number" ? { status } : {}),
      ...extra,
    };
  }
  return { name: "NonError", message: typeof e === "string" ? e : `non-error value thrown: ${safeJson(e)}` };
}

const asObject = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/**
 * Fills what the thrower could not know: the workspace and location ids named in the call's input or the job's data, the org name
 * and the user's email. Best effort: a lookup that fails leaves the field out, and this never throws.
 */
export async function enrichErrorInfo(db: Db, info: ErrorInfo): Promise<ErrorInfo> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<ErrorInfo>((resolve) => {
    timer = setTimeout(() => resolve(info), ENRICH_TIMEOUT_MS);
    timer.unref?.();
  });
  const lookup = lookUp(db, info);
  pending.add(lookup);
  void lookup.finally(() => pending.delete(lookup));
  try {
    return await Promise.race([lookup, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A lookup that has not answered by now is dropped: the report goes out with the fields it has. */
const ENRICH_TIMEOUT_MS = 2000;

/** SQLSTATE and connection error codes that mean the database or its connection is failing (not a constraint or a bad value). */
const DB_CODE = /^(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|CONNECT_TIMEOUT|CONNECTION_\w+|57014|57P0[1-5]|53\d{3}|08\w{3}|28P01|3D000)$/;
const DB_PHRASE = /too many clients|remaining connection slots|connection terminated|canceling statement due to statement timeout/i;
/**
 * An error that is itself a database or connection failure: looking up names would only add load to what is failing. Decided by error
 * codes and fixed driver phrases, never by words that can sit in customer text ("Liverpool Dental") or by "Failed query" alone (a unique violation).
 */
export function isDbFailure(info: ErrorInfo): boolean {
  const codes = [info.code, ...(info.causes ?? []).map((c) => c.code)].filter((c) => c !== undefined).map(String);
  return codes.some((c) => DB_CODE.test(c)) || [info.message, ...(info.causes ?? []).map((c) => c.message)].some((t) => DB_PHRASE.test(t));
}

/** One statement (and a 2 s statement_timeout the database enforces, so the query is cancelled, not just abandoned). */
async function lookUp(db: Db, info: ErrorInfo): Promise<ErrorInfo> {
  // name, message and stack first: on a real Error they are not enumerable, so a spread alone would drop them.
  const out: ErrorInfo = { ...info, name: info.name, message: info.message, stack: info.stack };
  try {
    const data = asObject(info.jobData) ?? asObject(info.input);
    const pick = (k: string) => (typeof data?.[k] === "string" && UUID.test(data[k] as string) ? (data[k] as string) : undefined);
    out.workspaceId ??= pick("workspaceId");
    out.locationId ??= pick("locationId");
    out.orgId ??= pick("orgId");
    const needOrg = !out.orgName && (out.orgId || out.locationId || out.workspaceId || out.userId);
    const needEmail = !out.userEmail && out.userId;
    if (isDbFailure(info) || (!needOrg && !needEmail)) return out;
    const ok = (v: string | undefined) => (v && UUID.test(v) ? v : null);
    const rows = (await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`set local statement_timeout = ${ENRICH_TIMEOUT_MS}`));
      // The org from what the error names: the org itself, a location, a workspace, or the user's only membership; then its name and the user's email.
      return tx.execute(sql`
        with o as (select coalesce(
          ${ok(out.orgId)}::uuid,
          (select org_id from locations where id = ${ok(out.locationId)}::uuid),
          (select org_id from workspaces where id = ${ok(out.workspaceId)}::uuid),
          (select min(org_id::text)::uuid from memberships where user_id = ${out.userId ?? null} having count(distinct org_id) = 1)
        ) as id)
        select o.id as org_id, (select name from organizations where id = o.id) as org_name, (select email from users where id = ${out.userId ?? null}) as email from o`);
    })) as unknown as { org_id: string | null; org_name: string | null; email: string | null }[];
    const r = rows[0];
    if (r?.org_id && !out.orgId) out.orgId = r.org_id;
    if (r?.org_name && !out.orgName) out.orgName = r.org_name;
    if (r?.email && !out.userEmail) out.userEmail = r.email;
  } catch {
    // the report simply carries fewer fields
  }
  return out;
}

const MAX_WHERE = 1000;

/** One line saying where an error happened and for whom, stored as the row's latest context and put in the alert email. Null when nothing is known. */
export function whereLine(source: ErrorSource, info: ErrorInfo): string | null {
  const parts = [
    info.route && `route ${info.route}`,
    info.action && `action ${info.action}`,
    info.jobName && `job ${info.jobName}`,
    info.orgName || info.orgId ? `org ${[info.orgName, info.orgId && `(${info.orgId})`].filter(Boolean).join(" ")}` : "",
    info.userEmail || info.userId ? `user ${[info.userEmail, info.userId && `(${info.userId})`].filter(Boolean).join(" ")}` : "",
    info.workspaceId && `workspace ${info.workspaceId}`,
    info.locationId && `location ${info.locationId}`,
    info.url && `${info.method ?? "GET"} ${scrubUrl(info.url)}`,
  ].filter(Boolean);
  if (parts.length === 0) return null;
  // One line: a newline in an org name or url would split the stored context (the admin MCP reads it line by line).
  return scrubCredentials(`at: ${source} | ${parts.join(" | ")}`.replace(/\s+/g, " ")).slice(0, MAX_WHERE);
}

/** The text stored and emailed for an error: name, real message, then the cause chain. Credentials removed, cut to the message cap. */
export function messageOf(info: ErrorInfo): string {
  // Each part on its own: a `Failed query ... params:` message is cut at its params, which must not swallow the causes after it.
  const parts = [`${info.name}: ${info.message}`, ...(info.causes ?? []).map((c) => `caused by ${c.name}: ${c.message}`)];
  return capMessage(parts.map((p) => sanitizeMessage(p)).join("\n"));
}

/**
 * Counts one occurrence of a server error and, at most once per alert window per fingerprint,
 * emails it. Never throws (an error reporter that throws hides the original error).
 * Returns whether this call sent the alert.
 */
export function recordError(
  db: Db,
  source: ErrorSource,
  info: ErrorInfo,
  now: Date = new Date(),
  jobIds: string | null = null,
): Promise<boolean> {
  const p = recordErrorNow(db, source, info, now, jobIds);
  pending.add(p);
  void p.finally(() => pending.delete(p));
  return p;
}

const pending = new Set<Promise<unknown>>();
/** Waits (at most `ms`) for reports still being recorded, so a shutdown does not lose the error that caused it. */
export async function drainPendingReports(ms = 2000): Promise<void> {
  if (pending.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.allSettled([...pending]), new Promise((r) => (timer = setTimeout(r, ms)))]);
  clearTimeout(timer);
}

async function recordErrorNow(
  db: Db,
  source: ErrorSource,
  info: ErrorInfo,
  now: Date = new Date(),
  /** OPS3: `jobContext` of the failed job. Stored first in the latest context; not part of the fingerprint or the count. */
  jobIds: string | null = null,
): Promise<boolean> {
  try {
    info = await enrichErrorInfo(db, info);
    try {
      forwarder?.(source, info);
    } catch (e) {
      console.error("[monitoring] error forwarder failed", e instanceof Error ? sanitizeMessage(e.message) : e);
    }
    const fingerprint = fingerprintOf(source, info);
    const message = messageOf(info);
    const where = whereLine(source, info);
    // Latest context: the ids of the records a failed job was about (the admin MCP matches on them), then where it happened.
    const context = [jobIds, where].filter(Boolean).join("\n") || null;
    await db
      .insert(errorEvents)
      .values({ fingerprint, source, message, firstSeenAt: now, lastSeenAt: now, lastContext: context })
      .onConflictDoUpdate({
        target: errorEvents.fingerprint,
        set: {
          count: sql`${errorEvents.count} + 1`,
          lastSeenAt: now,
          // The newest occurrence's text: rows kept from before FX12 hold a stripped message, and the context below is the latest too.
          message,
          ...(context ? { lastContext: context } : {}),
        },
      });
    // One statement claims the alert, so web replicas racing on the same error send one email.
    const windowStart = new Date(now.getTime() - MONITORING.alertWindowMs);
    const claimed = await db
      .update(errorEvents)
      .set({ lastAlertedAt: now })
      .where(
        sql`${errorEvents.fingerprint} = ${fingerprint} and (${errorEvents.lastAlertedAt} is null or ${errorEvents.lastAlertedAt} <= ${windowStart.toISOString()}::timestamptz)`,
      )
      .returning({ count: errorEvents.count });
    if (claimed.length === 0) return false;
    await sendAlert(
      `Error in ${source}`,
      `${message}${where ? `\n\n${where}` : ""}\n\nSeen ${claimed[0]!.count} time(s) so far. Further repeats of this error are not emailed for ${MONITORING.alertWindowMs / 60000} minutes. See Settings > System health.`,
    );
    return true;
  } catch (e) {
    console.error("[monitoring] could not record an error", e instanceof Error ? sanitizeMessage(e.message) : e);
    return false;
  }
}

export async function recentErrors(db: Db | Tx, limit: number = MONITORING.recentErrorsShown) {
  return db.select().from(errorEvents).orderBy(desc(errorEvents.lastSeenAt)).limit(limit);
}

