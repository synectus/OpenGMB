import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AiProviderError, anthropicFailure } from "../ai/model";
import { errorFromInfo, toErrorInfo } from "./errors";
import { cleanScriptPath, scrubEvent, sentryOptions } from "./sentry-scrub";

// FX12 (owner decision, 2026-11-27) reverses the OBS1/OBS2 allowlist: an event carries the real message, the full stack, the concrete request URL,
// the action and its input, who and which org, and a job's data. Only credentials are removed. These tests pin both directions.

type Ev = {
  event_id?: string;
  exception: { values: { type: string; value: string; stacktrace?: { frames: Record<string, unknown>[] } }[] };
  tags: Record<string, string>;
  user?: Record<string, string>;
  request?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  message?: string;
};
const KEEP = {
  email: "jane.roe@example.com",
  review: "Terrible root canal, Dr Smith was rude",
  uuid: "3f2b8c1e-5a4d-4c6e-9b1a-0d2e7f8a9b10",
  url: "https://acme-dental.example.com/locations/3f2b8c1e?tab=reviews&page=2",
};
const message = `Could not reply to ${KEEP.email}: "${KEEP.review}" in ${KEEP.uuid} at ${KEEP.url}`;
const ev = (type = "Error", value = "x") => ({ tags: { service: "worker" }, exception: { values: [{ type, value }] } });
const run = (e: object, thrown?: unknown, extra?: Parameters<typeof scrubEvent>[2]) => scrubEvent(e, { originalException: thrown }, extra) as unknown as Ev;
const val = (o: Ev) => o.exception.values[0]!.value;

describe("scrubEvent keeps customer data (canary: a useful error)", () => {
  it("a customer email, a review text, a uuid and a concrete URL in the message arrive unchanged, for every error class", () => {
    for (const type of ["Error", "CoreError", "AccessError", "TypeError", "SyntaxError", "GoogleApiError", "AiProviderError", "DfsHttpError"]) {
      expect(val(run(ev(type, message)))).toBe(message);
    }
  });
  it("a JSON parse error keeps its quoted snippet; a V8 message keeps its value", () => {
    const j = `Unexpected token 'T', "Thank you for…" is not valid JSON`;
    expect(val(run(ev("SyntaxError", j)))).toBe(j);
    expect(val(run(ev("RangeError", "Invalid count value: -1")))).toBe("Invalid count value: -1");
  });
  it("the top-level message (a browser `throw \"text\"`) is kept", () => {
    expect(run({ message: message, exception: { values: [{ type: "Error", value: "x" }] } }).message).toBe(message);
  });
  it("the full stack is kept: every frame field, with a script URL reduced to its path for source maps", () => {
    const frames = [{ filename: "/app/a.ts", lineno: 12, colno: 3, in_app: true, function: "run", module: "m", context_line: "const x = 1", vars: { n: 1 } }];
    const out = run({ exception: { values: [{ type: "Error", value: "x", stacktrace: { frames } }] } });
    expect(out.exception.values[0]!.stacktrace!.frames).toEqual(frames);
  });
  it("cause chain values (separate exception values) are kept too", () => {
    const out = run({ exception: { values: [{ type: "Error", value: `inner ${KEEP.email}` }, { type: "Error", value: `outer ${KEEP.review}` }] } });
    expect(out.exception.values.map((v) => v.value)).toEqual([`inner ${KEEP.email}`, `outer ${KEEP.review}`]);
  });
  it("a long message is kept up to the 4000-character cap", () => {
    expect(val(run(ev("Error", "m".repeat(3500)))).length).toBe(3500);
    expect(val(run(ev("Error", "m".repeat(9000)))).length).toBeLessThanOrEqual(4000);
  });
});

describe("scrubEvent removes credentials only (canary)", () => {
  const secrets = ["Bearer abc.DEF-123", "ya29.A0ARrdaM-abc_DEF123", "hunter2secret", "4111 1111 1111 1111", "session=abc123cookie"];
  it("a Bearer token, a ya29. token, a password, a postgres password and a Luhn-valid card number in the message are removed", () => {
    // The connection string is built at run time so this file never holds a literal URL with a password (the community export scan flags that shape).
    const pgUrl = ["postgres://syngmb:", "hunter2secret", "@db.internal:5432/app"].join("");
    const text = `Authorization: Bearer abc.DEF-123 token ya29.A0ARrdaM-abc_DEF123 password=hunter2secret db ${pgUrl} card 4111 1111 1111 1111`;
    const v = val(run(ev("Error", text)));
    for (const s of secrets) expect(v).not.toContain(s);
    expect(v).toContain("postgres://syngmb:<redacted>@db.internal:5432/app");
  });
  it("a cookie header and a password field anywhere in the event are removed, even nested", () => {
    const out = run({
      ...ev(),
      request: { url: "https://x.test/p?access_token=hunter2secret&tab=a", headers: { Cookie: "session=abc123cookie", Authorization: "Bearer abc.DEF-123", Accept: "json" } },
      extra: { deep: { list: [{ password: "hunter2secret", note: KEEP.review }] } },
    });
    const text = JSON.stringify(out);
    for (const s of secrets) expect(text).not.toContain(s);
    expect(text).toContain("tab=a");
    expect(text).toContain(KEEP.review);
    expect(text).toContain("json");
  });
  it("the action input and a job's data have credentials removed and the rest kept", () => {
    const err = Object.assign(new Error("boom"), {
      obs: { action: "reviews.reply", input: { reviewId: KEEP.uuid, text: KEEP.review, apiKey: "sk-ABCDEFGHIJKLMNOPQRSTUV" }, jobName: "sync-reviews", jobData: { locationId: KEEP.uuid, refresh_token: "r-secret-1" } },
    });
    const out = run(ev(), err);
    const text = JSON.stringify(out.extra);
    expect(text).not.toMatch(/sk-ABC|r-secret-1/);
    expect(out.extra).toMatchObject({ action_input: { reviewId: KEEP.uuid, text: KEEP.review }, job_name: "sync-reviews", job_data: { locationId: KEEP.uuid } });
  });
});

describe("scrubEvent adds where and who", () => {
  const thrown = Object.assign(new Error("boom"), {
    code: "CONFLICT",
    status: 409,
    reason: "missing_permission",
    permission: "review:approve",
    resource: "location",
    obs: {
      route: "/reviews/[id]",
      url: `https://app.example.com/reviews/${KEEP.uuid}?tab=reply&token=hunter2secret`,
      method: "POST",
      action: "reviews.approve",
      surface: "ui",
      orgId: "11111111-2222-4333-8444-555555555555",
      orgName: "Acme Dental, Inc.",
      userId: "u123",
      userEmail: KEEP.email,
      workspaceId: "22222222-2222-4333-8444-555555555555",
      locationId: KEEP.uuid,
    },
  });
  it("tags: route, action, surface, org id and name, user id and email, workspace, location, reason, code, status", () => {
    const out = run(ev(), thrown);
    expect(out.tags).toMatchObject({
      service: "worker",
      route: "/reviews/[id]",
      action: "reviews.approve",
      surface: "web",
      org_id: "11111111-2222-4333-8444-555555555555",
      org_name: "Acme Dental, Inc.",
      user_id: "u123",
      user_email: KEEP.email,
      workspace_id: "22222222-2222-4333-8444-555555555555",
      location_id: KEEP.uuid,
      reason: "missing_permission",
      code: "CONFLICT",
      status: "409",
    });
  });
  it("user {id, email}, request {url with its query string, method}, and the machine fields in extra", () => {
    const out = run(ev(), thrown);
    expect(out.user).toEqual({ id: "u123", email: KEEP.email });
    expect(out.request).toEqual({ url: `https://app.example.com/reviews/${KEEP.uuid}?tab=reply&token=<redacted>`, method: "POST" });
    expect(out.extra).toMatchObject({ code: "CONFLICT", status: 409, reason: "missing_permission", permission: "review:approve", resource: "location", org_name: "Acme Dental, Inc." });
  });
  it("the browser supplies route, user and org when the error has none", () => {
    const out = run(ev(), new Error("x"), { route: "/reviews/[id]", user: { id: "u9", email: "a@b.co" }, org: { id: "o9", name: "Org Nine" } });
    expect(out.tags).toMatchObject({ route: "/reviews/[id]", user_id: "u9", user_email: "a@b.co", org_id: "o9", org_name: "Org Nine" });
    expect(out.user).toEqual({ id: "u9", email: "a@b.co" });
  });
  it("without an error object there is only service and surface; no user, request or extra is invented", () => {
    const out = run(ev());
    expect(out.tags).toEqual({ service: "worker", surface: "worker" });
    expect(out).not.toHaveProperty("user");
    expect(out).not.toHaveProperty("request");
    expect(out).not.toHaveProperty("extra");
  });
  it("tag values are cut to 200 characters", () => {
    const out = run(ev(), Object.assign(new Error("x"), { obs: { orgName: "N".repeat(500) } }));
    expect(out.tags.org_name).toHaveLength(200);
  });
  it("a real AiProviderError carries its real message, code and status", () => {
    const real = new AiProviderError(`The AI service answered with an error (HTTP 401) for Dr Smith ${KEEP.email}`, 401);
    const sent = errorFromInfo(toErrorInfo(real));
    expect(sent.message).toBe(real.message);
    const out = run(ev("CoreError", real.message), sent);
    expect(val(out)).toContain(KEEP.email);
    expect(out.tags).toMatchObject({ reason: "ai_provider_error", code: "CONFLICT", status: "401" });
    const fromFactory = anthropicFailure("messages", 429);
    expect(run(ev(fromFactory.name, fromFactory.message), errorFromInfo(toErrorInfo(fromFactory))).tags).toMatchObject({ status: "429" });
  });
});

describe("errorFromInfo and toErrorInfo carry the cause chain, input and who", () => {
  it("rebuilds the chain with names, messages and stacks", () => {
    const inner = Object.assign(new Error(`inner for ${KEEP.email}`), { name: "DbError" });
    const outer = new Error("outer", { cause: inner });
    const info = toErrorInfo(outer);
    expect(info.causes).toEqual([{ name: "DbError", message: `inner for ${KEEP.email}`, stack: inner.stack }]);
    const rebuilt = errorFromInfo(info);
    expect((rebuilt.cause as Error).message).toBe(`inner for ${KEEP.email}`);
    expect((rebuilt.cause as Error).name).toBe("DbError");
  });
  it("a non-Error value is kept, not hidden", () => {
    expect(toErrorInfo({ code: "x", reason: KEEP.review }).message).toContain(KEEP.review);
    expect(toErrorInfo(KEEP.review).message).toBe(KEEP.review);
  });
  it("obs fields (input, url, ids, names) reach the SDK error", () => {
    const e = errorFromInfo({ name: "Error", message: "m", input: { a: 1 }, userEmail: KEEP.email, orgName: "Acme", url: KEEP.url, jobName: "j", jobData: { b: 2 } });
    expect((e as unknown as { obs: object }).obs).toEqual({ input: { a: 1 }, userEmail: KEEP.email, orgName: "Acme", url: KEEP.url, jobName: "j", jobData: { b: 2 } });
  });
});

describe("scrubEvent: source maps still match", () => {
  it("a script URL is reduced to its path; app:// and file paths stay", () => {
    expect(cleanScriptPath("https://portal.customer-dental.example/_next/static/chunks/a.js?v=2#f")).toBe("/_next/static/chunks/a.js");
    expect(cleanScriptPath("app:///_next/static/chunks/x.js")).toBe("app:///_next/static/chunks/x.js");
    expect(cleanScriptPath("/app/apps/worker/src/index.ts")).toBe("/app/apps/worker/src/index.ts");
    const f = run({ exception: { values: [{ type: "Error", value: "x", stacktrace: { frames: [{ filename: "https://p.example/_next/static/c.js?token=x", abs_path: "https://p.example/_next/static/c.js" }] } }] } }).exception.values[0]!.stacktrace!.frames[0];
    expect(f).toEqual({ filename: "/_next/static/c.js", abs_path: "/_next/static/c.js" });
  });
  it("debug_meta images keep debug_id and a path-only code_file", () => {
    const out = scrubEvent({ debug_meta: { images: [{ type: "sourcemap", debug_id: "6a1f2c3e-1111-4222-8333-444455556666", code_file: "https://p.example/_next/static/chunks/a.js?x=1" }] } }) as { debug_meta: { images: object[] } };
    expect(out.debug_meta.images).toEqual([{ type: "sourcemap", debug_id: "6a1f2c3e-1111-4222-8333-444455556666", code_file: "/_next/static/chunks/a.js" }]);
    expect(scrubEvent({})).not.toHaveProperty("debug_meta");
  });
});

describe("sentryOptions", () => {
  it("is null without a DSN", () => {
    expect(sentryOptions("worker", {})).toBeNull();
    expect(sentryOptions("worker", { SENTRY_DSN: "  " })).toBeNull();
  });
  it("SDK auto-collection stays off (cookies, headers, bodies); our own context is attached by scrubEvent", () => {
    const o = sentryOptions("worker", { SENTRY_DSN: "https://k@glitchtip.example/1", SOURCE_COMMIT: "abc1234def" })!;
    expect(o.release).toBe("abc1234def");
    // any non-null tracesSampleRate (even 0) or a tracesSampler turns the SDK's tracing machinery on
    expect(o).not.toHaveProperty("tracesSampleRate");
    expect(o).not.toHaveProperty("tracesSampler");
    expect(o.tracePropagationTargets).toEqual([]);
    expect(o.sendDefaultPii).toBe(false);
    expect(o.environment).toBe("production");
    expect(JSON.stringify(o.dataCollection)).not.toContain("true");
    expect(o.beforeBreadcrumb()).toBeNull();
    expect(o.beforeSendLog()).toBeNull();
    expect(o.beforeSendMetric()).toBeNull();
    expect(o.beforeSendTransaction()).toBeNull();
  });
  it("canary: beforeSend is the credential scrubber for every runtime (a missing hook fails here)", () => {
    for (const service of ["web", "worker", "mcp", "browser"] as const) {
      const o = sentryOptions(service, { SENTRY_DSN: "https://k@g.example/1", NEXT_PUBLIC_SENTRY_DSN: "https://k@g.example/1" })!;
      expect(o.beforeSend, service).toBe(scrubEvent);
      const out = o.beforeSend(ev("Error", `keep ${KEEP.email} drop Bearer abc.DEF-123`)) as unknown as Ev;
      expect(val(out), service).toBe(`keep ${KEEP.email} drop Bearer <redacted>`);
    }
  });
  it("the browser's own beforeSend wrapper calls scrubEvent (source canary)", () => {
    const src = readFileSync(new URL("../../../../apps/web/instrumentation-client.ts", import.meta.url), "utf8");
    expect(src).toMatch(/beforeSend:\s*\(event, hint\) => scrubEvent\(withPageUrl\(event\), hint, getBrowserContext\(\)\)/);
  });
  it("ignores a non-sha release", () => {
    expect(sentryOptions("mcp", { SENTRY_DSN: "x", SOURCE_COMMIT: "main" })!.release).toBeUndefined();
  });
  it("browser reads only NEXT_PUBLIC_SENTRY_DSN", () => {
    expect(sentryOptions("browser", { SENTRY_DSN: "x" })).toBeNull();
    expect(sentryOptions("browser", { NEXT_PUBLIC_SENTRY_DSN: "x" })!.dsn).toBe("x");
  });
  it("imports only ./credential-scrub and ./sanitize (the browser bundle uses this file)", () => {
    const src = readFileSync(new URL("./sentry-scrub.ts", import.meta.url), "utf8");
    expect(src.match(/^import /gm)).toHaveLength(2);
    expect(src).toContain('from "./credential-scrub"');
    expect(src).toContain('from "./sanitize"');
  });
});

describe("FX12 review fixes: urls, grouping, scrubber failure", () => {
  it("a token in the request URL path is removed for /invite, /r, /e and /m (errors tagged by the thrown error and by the SDK)", () => {
    for (const route of ["invite", "r", "e", "m"]) {
      const thrown = Object.assign(new Error("x"), { obs: { url: `https://app.example.com/${route}/AbCdEf0123456789xyz?tab=a`, method: "GET" } });
      expect(run(ev(), thrown).request, route).toEqual({ url: `https://app.example.com/${route}/<token>?tab=a`, method: "GET" });
      const fromSdk = run({ ...ev(), request: { url: `https://app.example.com/${route}/AbCdEf0123456789xyz` } });
      expect(JSON.stringify(fromSdk.request), route).not.toContain("AbCdEf");
    }
  });
  it("without a fingerprint, two customers hitting the same bug group together; a different bug does not", () => {
    const fp = (v: string) => (run(ev("Error", v)) as unknown as { fingerprint: string[] }).fingerprint;
    expect(fp("Could not reply to a@acme.com in 3f2b8c1e-5a4d-4c6e-9b1a-0d2e7f8a9b10 (row 17)")).toEqual(fp("Could not reply to b@other.org in 11111111-5a4d-4c6e-9b1a-0d2e7f8a9b10 (row 9001)"));
    expect(fp("Could not reply to a@acme.com")).not.toEqual(fp("Could not delete a@acme.com"));
  });
  it("an explicit fingerprint is kept", () => {
    expect((run({ ...ev(), fingerprint: ["fixed"] }) as unknown as { fingerprint: string[] }).fingerprint).toEqual(["fixed"]);
  });
  it("a scrubber failure never drops the event or lets text through: a minimal safe event is sent", () => {
    const hostile = { ...ev("TypeError", "secret text jane@example.com"), get extra(): never { throw new Error("boom"); } };
    const out = run(hostile);
    expect(out.exception.values[0]).toEqual({ type: "TypeError", value: expect.stringContaining("could not be scrubbed") });
    expect(JSON.stringify(out)).not.toContain("jane@example.com");
    expect(out.tags).toMatchObject({ scrubber: "failed", service: "worker" });
  });
  it("an Invalid Date in the event does not fail the scrub", () => {
    expect(run({ ...ev(), extra: { when: new Date("nope") } }).extra).toEqual({ when: "Invalid Date" });
  });
});

describe("FX12 second review: group keys", () => {
  const frame = (fn: string, file = "/app/a.ts") => ({ filename: file, function: fn, in_app: true });
  const fp = (value: string, frames: object[] = [frame("run")]) =>
    (run({ exception: { values: [{ type: "Error", value, stacktrace: { frames: [...frames].reverse() } }] } }) as unknown as { fingerprint: string[] }).fingerprint;
  it("an HTTP 404 and a 503 from one place are different issues; the same bug for two customers is one", () => {
    expect(fp("Request failed with status code 404")).not.toEqual(fp("Request failed with status code 503"));
    expect(fp("Could not reply to a@acme.com (HTTP 404)")).toEqual(fp("Could not reply to b@other.org (HTTP 404)"));
  });
  it("two functions in one file are different issues", () => {
    expect(fp("boom", [frame("readThing")])).not.toEqual(fp("boom", [frame("writeThing")]));
  });
  it("the top three of our own frames count, not only the first", () => {
    expect(fp("boom", [frame("a"), frame("b"), frame("c")])).not.toEqual(fp("boom", [frame("a"), frame("b"), frame("d")]));
  });
  it("browser frames (all bundled chunks) are left out: the same bug across deploys is one issue, two routes are two", () => {
    const f = (file: string, fn: string, route: string) =>
      (run({ exception: { values: [{ type: "Error", value: "boom", stacktrace: { frames: [{ filename: `https://app.example.com/_next/static/chunks/${file}`, function: fn, in_app: true }] } }] } }, undefined, { route }) as unknown as { fingerprint: string[] }).fingerprint;
    expect(f("4bd1b696-abc123def456.js", "ox", "/reviews/[id]")).toEqual(f("9zz9y8x7-fedcba654321.js", "qp", "/reviews/[id]"));
    expect(f("4bd1b696-abc123def456.js", "ox", "/reviews/[id]")).not.toEqual(f("4bd1b696-abc123def456.js", "ox", "/posts/[id]"));
  });
  it("Minified React error #418 and #310 stay separate", () => {
    const r = (n: number) => `Minified React error #${n}; visit https://react.dev/errors/${n} for the full message`;
    expect(fp(r(418))).not.toEqual(fp(r(310)));
    expect(fp(r(418))).toEqual(fp(r(418)));
  });
});
