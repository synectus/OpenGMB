import { scrubCredentials, scrubDeep, scrubMessage, scrubUrl } from "./credential-scrub";
import { GROUP_FRAMES, groupParts, isBundledPath } from "./sanitize";

/**
 * What an error-tracking server (GlitchTip) receives. FX12 (owner decision, 2026-11-27) reverses the OBS1/OBS2 allowlist: GlitchTip is self-hosted
 * and only the owner's team reads it, so an error is sent as it happened (the real message of every error class, the cause chain, the full stack,
 * the concrete request URL with its query string, the action and its input, the user's id and email, the org's id and name, workspace and
 * location ids, a job's name and data). "If we don't know what the issue is, we cannot solve it."
 * The ONLY thing removed is a credential (credential-scrub.ts): Authorization and Cookie headers, bearer, OAuth and session tokens, auth
 * codes, API keys, passwords, signing secrets, encryption keys, database passwords, full card numbers. The same scrubber runs on every
 * runtime (web server, browser, worker, mcp) because `sentryOptions().beforeSend` is `scrubEvent`.
 * This file imports nothing but ./credential-scrub, so the browser bundle can use it.
 */

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null);

type Hint = { originalException?: unknown } | undefined;

/** Longest tag value GlitchTip stores. */
const MAX_TAG = 200;
const SURFACES: Record<string, string> = { ui: "web", web: "web", mcp: "mcp", rest: "rest", worker: "worker" };

/**
 * A script URL reduced to its path. Not a privacy rule: GlitchTip matches source maps by the bundle's path and debug id, and the path-only
 * form is the one verified live on 2026-11-26 (OBS2). app:// and file:// paths stay as they are.
 */
export function cleanScriptPath(v: unknown): unknown {
  if (typeof v !== "string") return v;
  if (/^(app|file):/i.test(v)) return v;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v) || v.startsWith("//")) {
    try {
      return new URL(v, "http://x.invalid").pathname;
    } catch {
      return "<url>";
    }
  }
  return v.replace(/[?#].*$/, "");
}

function cleanFrame(f: unknown): unknown {
  const o = obj(f);
  if (!o) return f;
  const out = { ...o };
  if ("filename" in out) out.filename = cleanScriptPath(out.filename);
  if ("abs_path" in out) out.abs_path = cleanScriptPath(out.abs_path);
  return out;
}

function cleanException(v: unknown): unknown {
  const e = obj(v);
  if (!e) return v;
  const out: Json = { ...e };
  if (typeof out.value === "string") out.value = scrubMessage(out.value);
  const frames = obj(out.stacktrace)?.frames;
  if (Array.isArray(frames)) out.stacktrace = { ...obj(out.stacktrace), frames: frames.map(cleanFrame) };
  return out;
}

const tagValue = (v: unknown): string | undefined => {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return typeof v === "string" && v ? scrubMessage(v).slice(0, MAX_TAG) : undefined;
};

/** What the browser knows and the thrown error cannot: the route pattern, who is signed in, which org. */
export type BrowserContext = { route?: string; user?: { id?: string; email?: string }; org?: { id?: string; name?: string } };

/**
 * Returns a NEW object: the event as the SDK built it, with every credential removed, plus the context from the thrown error's `obs`
 * field (set by `errorFromInfo`) or from the browser (`extra`). Request, user, tags and extra are filled from it.
 */
export function scrubEvent<T extends object>(event: T, hint?: Hint, extra?: BrowserContext): T {
  try {
    return scrubEventUnsafe(event, hint, extra);
  } catch {
    return minimalEvent(event);
  }
}

/** What is sent when the scrubber itself fails: the event is not dropped and nothing unscrubbed leaves, only ids, class names and fixed text. */
function minimalEvent<T extends object>(event: T): T {
  const e = event as Json;
  const out: Json = {};
  for (const k of ["event_id", "timestamp", "level", "platform", "release", "environment"]) if (typeof e[k] === "string" || typeof e[k] === "number") out[k] = e[k];
  const values = obj(e.exception)?.values;
  out.exception = { values: (Array.isArray(values) ? values : [{}]).map((v) => ({ type: typeof obj(v)?.type === "string" ? obj(v)!.type : "Error", value: "[the error report could not be scrubbed, so its text was dropped]" })) };
  const service = obj(e.tags)?.service;
  out.tags = { scrubber: "failed", ...(typeof service === "string" ? { service } : {}) };
  return out as unknown as T;
}

/**
 * A stable group key: the class, the message with its customer-specific parts replaced (an HTTP status or React error number kept), and the
 * top frames of our own code as file:function. One bug is one issue however many customers hit it; two bugs are not merged.
 */
function groupKey(out: Json, route: string | undefined, action: string | undefined, jobName: string | undefined): string[] | undefined {
  const first = obj((obj(out.exception)?.values as unknown[] | undefined)?.[0]);
  if (!first) return undefined;
  const frames = obj(first.stacktrace)?.frames;
  const ours = Array.isArray(frames) ? [...frames].reverse().map(obj).filter((f): f is Json => !!f && f.in_app !== false) : [];
  // Bundled chunks (every browser frame, and Next's server chunks) are left out: their file names change with each deploy and their
  // function names are minified. The route, action or job stands in for them.
  const source = ours.filter((f) => !isBundledPath(String(f.module ?? f.filename ?? "")));
  const where = source.slice(0, GROUP_FRAMES).map((f) => `${String(cleanScriptPath(f.module ?? f.filename ?? ""))}:${String(f.function ?? "")}`);
  const parts = groupParts(String(first.type ?? "Error"), String(first.value ?? ""), where);
  return source.length < ours.length ? [...parts, `${route ?? ""}~${action ?? ""}~${jobName ?? ""}`] : parts;
}

function scrubEventUnsafe<T extends object>(event: T, hint?: Hint, extra?: BrowserContext): T {
  const out = scrubDeep(event) as Json;
  // Without an explicit fingerprint (the forwarders set one) the SDK groups by message text, and a message that names a customer would
  // open one issue per customer.
  if (!Array.isArray(out.fingerprint)) {
    const where = obj(obj(hint?.originalException)?.obs) ?? {};
    const str = (k: string) => (typeof where[k] === "string" ? (where[k] as string) : undefined);
    const key = groupKey(out, extra?.route ?? str("route"), str("action"), str("jobName"));
    if (key) out.fingerprint = key;
  }
  const values = obj(out.exception)?.values;
  if (Array.isArray(values)) out.exception = { ...obj(out.exception), values: values.map(cleanException) };
  if (typeof out.message === "string") out.message = scrubMessage(out.message);
  const images = obj(out.debug_meta)?.images;
  if (Array.isArray(images)) {
    out.debug_meta = {
      ...obj(out.debug_meta),
      images: images.map((img) => {
        const i = obj(img);
        return i && "code_file" in i ? { ...i, code_file: cleanScriptPath(i.code_file) } : img;
      }),
    };
  }

  const thrown = hint?.originalException && typeof hint.originalException === "object" ? (hint.originalException as Json) : null;
  const o = obj(thrown?.obs) ?? {};
  const str = (k: string): string | undefined => (typeof o[k] === "string" && o[k] ? (o[k] as string) : undefined);

  const service = obj(out.tags)?.service;
  const fallback = service === "browser" ? "web" : typeof service === "string" ? service : undefined;
  const surface = (str("surface") ? SURFACES[str("surface")!] : undefined) ?? (fallback ? SURFACES[fallback] : undefined);
  const userId = str("userId") ?? extra?.user?.id;
  const userEmail = str("userEmail") ?? extra?.user?.email;
  const orgId = str("orgId") ?? extra?.org?.id;
  const orgName = str("orgName") ?? extra?.org?.name;
  const tags: Record<string, string | undefined> = {
    route: tagValue(extra?.route ?? str("route")),
    action: tagValue(str("action")),
    surface,
    org_id: tagValue(orgId),
    org_name: tagValue(orgName),
    user_id: tagValue(userId),
    user_email: tagValue(userEmail),
    workspace_id: tagValue(str("workspaceId")),
    location_id: tagValue(str("locationId")),
    job: tagValue(str("jobName")),
    reason: tagValue(thrown?.reason),
    code: tagValue(thrown?.code),
    status: tagValue(thrown?.status),
    release: typeof out.release === "string" ? out.release : undefined,
  };
  const merged: Record<string, unknown> = { ...obj(out.tags) };
  for (const [k, v] of Object.entries(tags)) if (v !== undefined) merged[k] = v;
  if (Object.keys(merged).length) out.tags = merged;

  if (userId || userEmail) out.user = { ...obj(out.user), ...(userId ? { id: userId } : {}), ...(userEmail ? { email: userEmail } : {}) };

  // The concrete request URL with its query string (credential parameters removed) and the HTTP method.
  const url = str("url");
  const method = str("method");
  if (url || method) out.request = { ...obj(out.request), ...(url ? { url: scrubCredentials(scrubUrl(url)) } : {}), ...(method ? { method } : {}) };

  const detail: Json = {};
  for (const k of ["code", "status", "reason", "permission", "resource"]) if (thrown?.[k] !== undefined && thrown[k] !== null) detail[k] = thrown[k];
  if (o.input !== undefined) detail.action_input = o.input;
  if (o.jobData !== undefined) detail.job_data = o.jobData;
  if (str("jobName")) detail.job_name = str("jobName");
  if (orgName) detail.org_name = orgName;
  if (str("workspaceId")) detail.workspace_id = str("workspaceId");
  if (str("locationId")) detail.location_id = str("locationId");
  if (Object.keys(detail).length) out.extra = { ...obj(out.extra), ...(scrubDeep(detail) as Json) };
  return out as unknown as T;
}

export type SentryService = "web" | "worker" | "mcp" | "browser";

export type SentryOptionsOut = {
  dsn: string;
  release: string | undefined;
  environment: string;
  sendDefaultPii: false;
  dataCollection: {
    userInfo: false;
    cookies: false;
    httpHeaders: false;
    httpBodies: [];
    urlQueryParams: false;
    graphQL: { document: false; variables: false };
    genAI: { inputs: false; outputs: false };
    mcp: { inputs: false; outputs: false };
    databaseQueryData: false;
    queues: false;
    stackFrameVariables: false;
    frameContextLines: 0;
  };
  tracePropagationTargets: [];
  beforeSend: <T extends object>(event: T, hint?: { originalException?: unknown }) => T;
  beforeSendTransaction: () => null;
  beforeBreadcrumb: () => null;
  beforeSendLog: () => null;
  beforeSendMetric: () => null;
  initialScope: { tags: { service: SentryService } };
};

const SHA = /^[0-9a-f]{7,40}$/;

/** Null when no DSN is set: the caller must then not import or init the SDK at all. */
export function sentryOptions(
  service: SentryService,
  env: Record<string, string | undefined>,
): SentryOptionsOut | null {
  const dsn = (service === "browser" ? env.NEXT_PUBLIC_SENTRY_DSN : env.SENTRY_DSN)?.trim();
  if (!dsn) return null;
  const commit = (env.SOURCE_COMMIT ?? env.GIT_COMMIT_SHA)?.trim();
  return {
    dsn,
    release: commit && SHA.test(commit) ? commit : undefined,
    environment: env.SENTRY_ENVIRONMENT?.trim() || "production",
    sendDefaultPii: false,
    // FX12: the SDK's own automatic collection stays off (it would add cookies, headers and bodies we then have to filter). What we
    // want sent, we attach ourselves in `scrubEvent` from the thrown error. In SDK 11 the defaults are ON and sendDefaultPii alone does not turn them off.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
      frameContextLines: 0,
    },
    // No tracesSampleRate / tracesSampler on purpose: the SDK treats any non-null value (even 0) as "tracing on" and sets up its spans machinery.
    // No sentry-trace / baggage header on any outgoing request (it would send a trace id to Google, Anthropic and others).
    tracePropagationTargets: [],
    beforeSend: scrubEvent,
    beforeSendTransaction: () => null,
    beforeBreadcrumb: () => null,
    // Logs and metrics are off by default (enableLogs, no metrics integration); these make sure none can ever leave.
    // beforeSendSpan is not set: it cannot drop a span (its type must return one), and with no tracesSampleRate no span exists.
    beforeSendLog: () => null,
    beforeSendMetric: () => null,
    initialScope: { tags: { service } },
  };
}
