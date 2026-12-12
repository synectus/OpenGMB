import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { foodMenuFailure } from "./food-menu";
import { linkFailure, reasonText } from "./profile-editor";
import { roleHasPermission } from "../../../packages/core/src/permissions";
import { AI_BLOCKS } from "../../../packages/core/src/ai/clean-output";
import problems from "../messages/pages/problems";
import {
  actionErrorCode,
  failureLabel,
  failureProblem,
  fixAllowed,
  FIX_PERMISSION,
  FIX_PERMISSIONS,
  failureSentence,
  FIX_HREF,
  FIX_MESSAGE,
  isKnownFailure,
  KNOWN_CODES,
  KNOWN_PREFIXES,
  isLinkFix,
  type FixKind,
} from "./failure-labels";

describe("link fixes also offer Try again; edit fixes do not (OM2)", () => {
  it("reconnect, re-link, open locations, billing and support are link fixes; edit, retry and remove are not", () => {
    for (const f of ["reconnect_google", "relink_location", "open_locations", "open_billing", "contact_support"] as const) expect(isLinkFix(f), f).toBe(true);
    for (const f of ["edit", "retry", "remove_from_queue", null] as const) expect(isLinkFix(f), String(f)).toBe(false);
    expect(isLinkFix(failureProblem("connection_removed").fix)).toBe(true);
    expect(isLinkFix(failureProblem("google_http_400").fix)).toBe(false); // a retry would fail again
    expect(isLinkFix(failureProblem("guardrail_blocked:P.phone").fix)).toBe(false);
  });
});

describe("lowercase stored codes keep their specific sentence; only uppercase core codes read generic (OM2)", () => {
  it("conflict (a profile target) is not CONFLICT (an action refusal)", () => {
    expect(failureSentence("conflict")).toBe("This was changed on Google after it was prepared, so nothing was sent.");
    expect(failureSentence("CONFLICT")).toBe("This changed while you were working. Reload and try again.");
    expect(reasonText("conflict")).toBe("This was changed on Google after it was prepared, so nothing was sent.");
    expect(foodMenuFailure("google_writes_disabled")).toBe("Posting to Google is paused on our side. Nothing was sent.");
    expect(foodMenuFailure("google_http_403")).toBe("Google refused because the connected Google account is not allowed to manage this profile.");
    expect(linkFailure("location_inactive")).toBe("This location is switched off in OpenGMB, so nothing was sent.");
  });
  it("a refused publish or send-back keeps its own meaning", () => {
    expect(actionErrorCode({ code: "CONFLICT", message: "This reply is already being posted" })).toBe("already_posting");
    expect(actionErrorCode({ code: "CONFLICT", message: "Reply changed while it was being updated" })).toBe("CONFLICT");
    expect(actionErrorCode({ code: "CONFLICT", message: "This review was removed from Google, so nothing can be written for it." })).toBe("review_gone"); // FX16
    expect(actionErrorCode({ code: "FORBIDDEN", message: "x" })).toBe("FORBIDDEN");
    expect(failureSentence("already_posting")).toBe("This reply is already being posted. Give it a minute.");
  });
});

describe("core action error codes have plain sentences (OM2)", () => {
  it("every CoreErrorCode is mapped, so no screen shows CODE: message", () => {
    const src = readFileSync(new URL("errors.ts", new URL("../../../packages/core/src/", import.meta.url)), "utf8");
    const codes = [...src.slice(0, src.indexOf("/** Base")).matchAll(/\| "([A-Z_]+)"/g)].map((m) => m[1]!);
    expect(codes.length, "canary: codes found").toBeGreaterThanOrEqual(8);
    for (const c of codes) {
      expect(isKnownFailure(c), c).toBe(true);
      expect(failureSentence(c)).not.toMatch(/_|CONFLICT|FORBIDDEN/);
    }
    expect(failureSentence("send_back_unconfirmed")).toMatch(/cannot confirm this reply is not on Google/);
    console.info(`OM2 core error codes: ${codes.length} codes, all mapped`);
  });
});

describe("fix buttons honour the role (OM2)", () => {
  const roles = ["owner", "admin", "manager", "client_approver", "client_viewer"] as const;
  it("reconnect_google needs google:manage, relink_location location:manage, open_billing billing:manage; the rest are open", () => {
    expect(FIX_PERMISSION).toEqual({ reconnect_google: "google:manage", relink_location: "location:manage", open_billing: "billing:manage" });
    for (const role of roles) {
      const granted = FIX_PERMISSIONS.filter((p) => roleHasPermission(role, p));
      for (const [fix, perm] of Object.entries(FIX_PERMISSION)) {
        expect(fixAllowed(fix as FixKind, granted), `${role} ${fix}`).toBe(roleHasPermission(role, perm));
      }
      for (const fix of ["retry", "edit", "remove_from_queue", "contact_support", "open_locations"] as const) expect(fixAllowed(fix, granted)).toBe(true);
    }
    // The canary: at least one role is refused and at least one allowed, or this test checks nothing.
    expect(roles.filter((r) => roleHasPermission(r, "google:manage")).length).toBeGreaterThan(0);
    expect(roles.filter((r) => !roleHasPermission(r, "google:manage")).length).toBeGreaterThan(0);
  });
});

describe("failureProblem: the plain-English problem map (OM2)", () => {
  it("canary: google_http_404 on a reply says the review is gone and offers Remove from queue", () => {
    expect(failureSentence("google_http_404", "reply")).toBe("This review no longer exists on Google, or its location moved to another Google account, so the reply cannot be posted.");
    expect(failureProblem("google_http_404", "reply").fix).toBe("remove_from_queue");
    expect(problems.en.fix.removeFromQueue).toBe("Remove from queue");
  });
  it("google_http_404 elsewhere is a missing profile or post, fixed by re-linking the location (a link, no handler needed)", () => {
    expect(failureSentence("google_http_404", "post")).toBe("Google could not find this profile or post. It may have been removed or changed.");
    expect(failureProblem("google_http_404").fix).toBe("relink_location");
    expect(FIX_HREF.relink_location).toBe("/locations/import");
    expect(failureProblem("location_inactive").fix).toBe("open_locations");
  });
  it("the Google status families", () => {
    expect(failureProblem("google_http_401").fix).toBe("reconnect_google");
    expect(failureProblem("google_http_403").fix).toBe("reconnect_google");
    expect(failureProblem("google_http_400").fix).toBe("edit");
    expect(failureProblem("google_http_409").fix).toBe("retry");
    expect(failureProblem("google_http_429").key).toBe(failureProblem("google_rate_limited").key);
    for (const s of [500, 502, 503, 504]) expect(failureProblem(`google_http_${s}`).key).toBe("googleDown");
    expect(failureProblem("google_http_418").fix).toBe("contact_support");
  });
  it("prefixed codes keep their detail", () => {
    expect(failureSentence("guardrail_blocked:P.phone,P.cta")).toBe(
      "Blocked by the safety checks: A phone number in the post text; The button is not valid.",
    );
    expect(failureSentence("delete_failed:google_http_403")).toBe(
      "The delete did not go through. Google refused because the connected Google account is not allowed to manage this profile.",
    );
    expect(failureProblem("delete_failed:google_http_403").fix).toBe("reconnect_google");
    expect(failureSentence("attributes_failed:google_rate_limited")).toBe(
      "The main details were saved, but the extra details were not. Google asked us to slow down, so this was not sent.",
    );
  });
  it("AI blocks use the same words as common.aiBlock, one fix each", () => {
    for (const b of Object.values(AI_BLOCKS)) {
      expect(failureSentence(b.id)).toBe(b.message);
      expect(failureProblem(b.id).fix).not.toBeNull();
      expect(failureProblem(`guardrail_blocked:${b.id}`).key).toBe(failureProblem(b.id).key);
    }
    expect(failureProblem("AI.credit").fix).toBe("open_billing");
  });
  it("an unknown code never becomes the sentence; the code is kept for Details", () => {
    const p = failureProblem("zz_not_a_code");
    expect(failureSentence("zz_not_a_code")).toBe("Something went wrong.");
    expect(p.unknownCode).toBe("zz_not_a_code");
    expect(p.fix).toBe("contact_support");
    expect(isKnownFailure("zz_not_a_code")).toBe(false);
  });
  it("failureLabel keeps its contract: the sentence for a known code, the code itself for an unknown one", () => {
    expect(failureLabel("connection_removed")).toBe("The Google connection was removed, so nothing was sent.");
    expect(failureLabel("zz_not_a_code")).toBe("Something went wrong (ref zz_not_a_code)");
  });
  it("the older callers' codes all have words", () => {
    for (const c of ["google_writes_disabled", "location_inactive", "location_not_linked_to_google", "conflict", "warnings_require_acknowledgement", "publish_lost", "unexpected_error", "google_access_lost", "google_location_not_found"]) {
      expect(isKnownFailure(c), c).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Sweep: every failure code core can store is labelled. The extractors read the core source, so a
// new code added there without a sentence fails here. They carry a known-positive fixture and fail
// on zero; the output names what was inspected.
const CORE = new URL("../../../packages/core/src/", import.meta.url);
// Every non-test file of core is read: a new job in any folder is covered without editing this list.
const FILES = readdirSync(CORE, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).sort();

/** `anyGoogleLiteral`: google/errors.ts, where every "google_*" literal is a code; elsewhere only a returned one is (sync.ts also has the step name "google_sync"). */
export function extractCodes(src: string, anyGoogleLiteral = false): { codes: Set<string>; prefixes: Set<string> } {
  const codes = new Set<string>();
  const prefixes = new Set<string>();
  const add = (m: RegExpMatchArray) => codes.add(m[1]!);
  for (const m of src.matchAll(/\b(?:fail|failReply|failReviewSync|recordFailure)\(\s*(?:[\w.]+,\s*){0,2}"([a-z][a-z0-9_]*)"/g)) add(m);
  for (const block of src.matchAll(/\b[A-Z_]*REASONS\s*=\s*\{([^}]*)\}/g)) {
    for (const m of block[1]!.matchAll(/:\s*"([a-z][a-z0-9_]*)"/g)) add(m);
  }
  for (const m of src.matchAll(/\bREPLY_STUCK_REASON\s*=\s*"([a-z][a-z0-9_]*)"/g)) add(m);
  const google = anyGoogleLiteral ? /"(google_(?!http)[a-z0-9_]+)"/g : /\breturn "(google_(?!http)[a-z0-9_]+)"/g;
  for (const m of src.matchAll(google)) add(m);
  for (const m of src.matchAll(/\b(?:failureReason|error): "([a-z][a-z0-9_]*)"/g)) if (!/error_description|APIError|body:/.test(src.slice(Math.max(0, m.index! - 80), m.index!))) add(m);
  // A `name:${...}` template is a failure prefix when an error or failureReason value is being built right there.
  for (const m of src.matchAll(/`([a-z_]+):\$\{/g)) if (/\b(error|failureReason)\s*[:=][^`]{0,160}$/.test(src.slice(Math.max(0, m.index! - 200), m.index!))) prefixes.add(m[1]!);
  return { codes, prefixes };
}

describe("every failure code core can store has a plain sentence (OM2 canary)", () => {
  const found = { codes: new Set<string>(), prefixes: new Set<string>() };
  for (const f of FILES) {
    const r = extractCodes(readFileSync(new URL(f, CORE), "utf8"), f === "google/errors.ts");
    r.codes.forEach((c) => found.codes.add(c));
    // A `name:${...}` template is a failure prefix only in a file that also stores failure codes (others build keys and labels).
    if (r.codes.size > 0) r.prefixes.forEach((c) => found.prefixes.add(c));
  }

  it("canary: the extractor matches a known-positive fixture", () => {
    const fx = extractCodes(`
      if (!target) return fail("review_missing");
      return failReply(db, reply.id, "connection_removed");
      await failReviewSync(db, syncId, "google_fetch_failed");
      const REASONS = { inactive: "location_inactive", unexpected: "unexpected_error" } as const;
      error: \`guardrail_blocked:\${ids.join(",")}\`,
      .set({ status: "failed", error: "stale", failureReason: "zz_set_code" })
    `);
    expect([...fx.codes].sort()).toEqual(["connection_removed", "google_fetch_failed", "location_inactive", "review_missing", "stale", "unexpected_error", "zz_set_code"]);
    expect([...fx.prefixes]).toEqual(["guardrail_blocked"]);
  });

  it("reads the whole of core and finds the folders' codes", () => {
    expect(FILES.length).toBeGreaterThan(200);
    for (const must of ["invalid_payload", "upload_expired"]) expect([...found.codes], `the extractor lost ${must} (locationOps/jobs.ts)`).toContain(must);
  });

  it("finds codes in core (fails on zero) and every one is mapped; prints the denominator", () => {
    const all = [...found.codes].sort();
    expect(all.length).toBeGreaterThanOrEqual(10);
    for (const must of ["review_missing", "publish_lost", "unexpected_error", "google_access_lost", "google_location_not_found", "google_fetch_failed", "cancelled"]) {
      expect(all, `the extractor lost ${must}`).toContain(must);
    }
    const unmapped = all.filter((c) => !isKnownFailure(c));
    console.info(`OM2 failure codes: ${all.length} codes, ${all.length - unmapped.length} mapped (${unmapped.length} unmapped); prefixes ${[...found.prefixes].sort().join(", ")}; read ${FILES.length} core files (all non-test)`);
    expect(unmapped, `codes without a plain sentence: ${unmapped.join(", ")}`).toEqual([]);
  });

  it("every prefix core builds (code:detail) is mapped", () => {
    expect([...found.prefixes].length).toBeGreaterThanOrEqual(3);
    for (const p of found.prefixes) expect(KNOWN_PREFIXES, p).toContain(p);
  });

  it("every code and prefix produces a sentence with no code words, no jargon, no em dash", () => {
    const samples = [...found.codes, ...KNOWN_CODES, "google_http_400", "google_http_404", "google_http_503", ...[...found.prefixes].map((p) => `${p}:google_http_404`), "guardrail_blocked:P.phone"];
    for (const c of new Set(samples)) {
      for (const ctx of [undefined, "reply", "post"] as const) {
        const text = failureSentence(c, ctx);
        expect(text, c).not.toMatch(/_|http|worker|guardrail|MCP|—/i);
        expect(text.length, c).toBeGreaterThan(10);
      }
    }
  });

  it("every message key and fix label exists in English, Hindi and Spanish; every fix is a link or a handler on the page", () => {
    const keys = new Set<string>();
    for (const c of new Set([...found.codes, ...KNOWN_CODES])) {
      for (const ctx of [undefined, "reply"] as const) {
        const p = failureProblem(c, ctx);
        if (!p.ai) keys.add(p.key);
        if (p.inner && !p.inner.ai) keys.add(p.inner.key);
        if (p.fix) expect(Object.keys(FIX_MESSAGE)).toContain(p.fix);
      }
    }
    for (const k of ["googleDown", "reviewGone", "guardrail", "deleteFailed", "attributesFailed", "unknown"]) keys.add(k);
    for (const lang of ["en", "hi", "es"] as const) {
      for (const k of keys) expect((problems[lang].codes as Record<string, string>)[k], `${lang}.${k}`).toBeTruthy();
      for (const f of Object.values(FIX_MESSAGE)) expect((problems[lang].fix as Record<string, string>)[f], `${lang}.fix.${f}`).toBeTruthy();
    }
    const onPage: FixKind[] = ["retry", "remove_from_queue", "edit"];
    for (const f of Object.keys(FIX_MESSAGE) as FixKind[]) expect(onPage.includes(f) || Boolean(FIX_HREF[f]), f).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Import results (FX6) have their own labels in the locations messages; every result and conflict
// reason core can return must have one. Worker words and "guardrail" stay out of the owner's problem copy.
import { PAGES } from "../messages/pages";

function strings(v: unknown, path = ""): [string, string][] {
  if (typeof v === "string") return [[path, v]];
  if (v && typeof v === "object") return Object.entries(v).flatMap(([k, x]) => strings(x, path ? `${path}.${k}` : k));
  return [];
}

describe("import results and owner copy (OM2)", () => {
  const src = readFileSync(new URL("locations/import.ts", CORE), "utf8");
  const enumOf = (key: string) => [...(new RegExp(`\\b${key}: z\\.enum\\(\\[([^\\]]*)\\]`).exec(src)?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!);
  const results = new Set(enumOf("result"));
  const reasons = new Set(enumOf("reason"));

  it("every import result and conflict reason has a sentence in en, hi and es", () => {
    expect(results.size, "canary: results found").toBeGreaterThanOrEqual(8);
    expect([...reasons].sort(), "canary: reasons found").toEqual(["lost_race", "other_account", "other_client"]);
    const loc = PAGES.locations;
    for (const lang of ["en", "hi", "es"] as const) {
      const m = loc[lang] as unknown as Record<string, string>;
      for (const r of results) expect(m[`result_${r}`], `${lang} result_${r}`).toBeTruthy();
      for (const r of reasons) expect(m[r === "other_account" ? "result_conflict" : `result_conflict_${r}`], `${lang} conflict ${r}`).toBeTruthy();
    }
    console.info(`OM2 import results: ${results.size} results, ${reasons.size} conflict reasons, all labelled in 3 languages`);
  });

  it("the problem copy and the reply and post waiting lines use no worker or guardrail words", () => {
    const owner: [string, unknown][] = [
      ["problems", PAGES.problems.en],
      ["reviews.reply", (PAGES.reviews.en as Record<string, unknown>).reply],
      ["reviews.sync", (PAGES.reviews.en as Record<string, unknown>).sync],
      ["reviews.openState", (PAGES.reviews.en as Record<string, unknown>).openState],
    ];
    let n = 0;
    const bad: string[] = [];
    for (const [ns, tree] of owner) {
      for (const [k, v] of strings(tree)) {
        n++;
        if (/worker|guardrail|—/i.test(v)) bad.push(`${ns}.${k}: ${v}`);
      }
    }
    expect(n, "canary: strings scanned").toBeGreaterThan(80);
    console.info(`OM2 owner copy: ${n} strings scanned, ${bad.length} with worker/guardrail/em dash`);
    expect(bad).toEqual([]);
  });
});
