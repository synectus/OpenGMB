import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AccessError, NoMembershipError, ReadOnlyViewError, authorize, authorizeAction, type Actor } from "../actor";
import { CoreError, annotateError } from "../errors";
import { executeAction } from "../executor";
import { errorFromInfo, toErrorInfo } from "./errors";
import { actions } from "../actions";
import { scrubEvent } from "./sentry-scrub";

const UID = "9f1c2d3e-0000-4000-8000-00000000abcd";
const OID = "11111111-2222-4333-8444-555555555555";
const viewer = { userId: UID, orgId: OID, role: "client_viewer", workspaceIds: [], surface: "ui", actorType: "user" } as unknown as Actor;
const event = (type: string, value = "m") => ({ tags: { service: "web" }, exception: { values: [{ type, value }] } });
const tags = (e: object) => (e as { tags: Record<string, string> }).tags;

describe("OBS2 reasons at the throw sites", () => {
  it("authorize: a missing permission names the permission, never the role text or an id", () => {
    let err: unknown;
    try {
      authorize(viewer, "review:approve");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AccessError);
    expect(err).toMatchObject({ code: "FORBIDDEN", reason: "missing_permission", permission: "review:approve" });
    // FX12: the real message stays in the event value; the machine fields travel as tags and in extra.
    const out = scrubEvent(event("AccessError", (err as Error).message), { originalException: err }) as unknown as { exception: { values: { value: string }[] }; extra: Record<string, unknown> };
    expect(out.exception.values[0]!.value).toBe((err as Error).message);
    expect(tags(out)).toMatchObject({ reason: "missing_permission", code: "FORBIDDEN" });
    expect(out.extra).toMatchObject({ reason: "missing_permission", permission: "review:approve", code: "FORBIDDEN" });
  });

  it("executeAction tags the failure with action, user, org and surface, and the event carries them as tags", async () => {
    let err: unknown;
    try {
      await executeAction({} as never, viewer, "reviews.approve", {}, [
        { name: "reviews.approve", kind: "write", permission: "review:approve" } as never,
      ]);
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ reason: "missing_permission", obs: { action: "reviews.approve", userId: UID, orgId: OID, surface: "ui" } });
    const out = scrubEvent(event("AccessError"), { originalException: errorFromInfo(toErrorInfo(err)) }) as unknown as { tags: Record<string, string>; user: object };
    expect(out.tags).toMatchObject({ action: "reviews.approve", org_id: OID, user_id: UID, surface: "web", service: "web" });
    expect(out.user).toEqual({ id: UID });
    // FX12: the action's input travels with the error
    expect((err as { obs: { input: unknown } }).obs.input).toEqual({});
  });

  it("a token refused for read-only scope has its own reason", () => {
    const token = { ...viewer, role: "owner", workspaceIds: "all", scopes: ["read"] } as unknown as Actor;
    try {
      authorizeAction(token, { name: "x.y", permission: "workspace:read", kind: "write" });
      expect.unreachable();
    } catch (e) {
      expect(e).toMatchObject({ reason: "token_read_only" });
    }
  });

  it("annotateError: the innermost annotation wins and a frozen error does not throw", () => {
    const e = new CoreError("CONFLICT");
    annotateError(e, { action: "a.b" });
    annotateError(e, { action: "other", orgId: OID });
    expect((e as unknown as { obs: object }).obs).toEqual({ action: "a.b", orgId: OID });
    expect(() => annotateError(Object.freeze(new Error("x")), { action: "a.b" })).not.toThrow();
    expect(() => annotateError("string", { action: "a.b" })).not.toThrow();
  });
});

/** The text of each `new AccessError(...)` call in a source file, found by matching parentheses outside strings. */
function accessErrorCalls(src: string): string[] {
  const calls: string[] = [];
  for (const m of src.matchAll(/new AccessError\(/g)) {
    let depth = 1;
    let i = m.index! + m[0].length;
    let quote = "";
    for (; i < src.length && depth > 0; i++) {
      const c = src[i]!;
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = "";
      } else if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "(") depth++;
      else if (c === ")") depth--;
    }
    calls.push(src.slice(m.index!, i));
  }
  return calls;
}

describe("OBS2 coverage of the AccessError constructors", () => {
  it("every `new AccessError(` in core names a reason (denominator printed)", () => {
    const root = new URL("../../../..", import.meta.url).pathname;
    const files = execFileSync("git", ["ls-files", "packages/core/src/**/*.ts", "packages/core/src/*.ts"], { encoding: "utf8", cwd: root })
      .split("\n")
      .filter((f) => f && !f.endsWith(".test.ts"));
    const calls = files.flatMap((f) => accessErrorCalls(readFileSync(`${root}${f}`, "utf8")).map((c) => ({ f, c })));
    const missing = calls.filter(({ c }) => !c.includes("reason:"));
    console.log(`[OBS2] ${files.length} files, AccessError constructors: ${calls.length}, with a reason: ${calls.length - missing.length}`);
    // canary: the parser really finds the known sites (about 130)
    expect(calls.length).toBeGreaterThan(100);
    expect(accessErrorCalls('throw new AccessError("FORBIDDEN", `a (b) ${x}`)')).toHaveLength(1);
    expect(missing.map(({ f, c }) => `${f}: ${c.slice(0, 60)}`)).toEqual([]);
  });
});

describe("OBS2 action tag", () => {
  it("every registered action name arrives unchanged as the action tag (denominator printed)", () => {
    const names = actions.map((a) => a.name);
    const sent = names.filter((n) => tags(scrubEvent(event("Error"), { originalException: Object.assign(new Error("x"), { obs: { action: n } }) })).action === n);
    console.log(`[OBS2] ${names.length} registered actions, ${sent.length} sent unchanged as an action tag`);
    expect(names.length).toBeGreaterThan(100); // fail on zero; canary
    expect(names).toContain("workspaces.erase_data");
    expect(sent).toEqual(names);
  });
});

describe("OBS2 AccessError subclasses keep their reason in the event", () => {
  it("NoMembershipError and ReadOnlyViewError carry their reason and code as tags, with the real message", () => {
    for (const [type, E, reason] of [["NoMembershipError", NoMembershipError, "no_membership"], ["ReadOnlyViewError", ReadOnlyViewError, "read_only_view"]] as const) {
      const err = new E();
      const out = scrubEvent(event(type, `No account for pat@example.com (${err.message})`), { originalException: errorFromInfo(toErrorInfo(err)) }) as unknown as { exception: { values: { value: string }[] } };
      expect(tags(out)).toMatchObject({ reason, code: "FORBIDDEN" });
      expect(out.exception.values[0]!.value).toContain("pat@example.com");
    }
  });
});
