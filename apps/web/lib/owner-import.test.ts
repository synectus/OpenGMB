import { describe, expect, it } from "vitest";
import type { Available } from "./locations";
import { autoApproveMinStarsFor, clientNameFor, excerpt, firstName, importOutcome, planOwnerImport, resumeWelcome } from "./owner-import";

const loc = (n: string, o: Partial<Available[number]["locations"][number]> = {}): Available[number]["locations"][number] => ({
  locationName: `locations/${n}`,
  title: `Shop ${n}`,
  phone: null,
  addressSummary: "1 Main St",
  hasVoiceOfMerchant: true,
  alreadyImported: false,
  needsRelink: false,
  importedWorkspace: null,
  ...o,
});
const acct = (...locations: Available[number]["locations"]): Available => [{ accountName: "accounts/1", displayName: "Me", truncated: false, locations }];

describe("planOwnerImport", () => {
  it("one location: set it up without a screen", () => {
    const p = planOwnerImport(acct(loc("1")));
    expect(p).toMatchObject({ kind: "auto", location: { locationName: "locations/1", accountName: "accounts/1", title: "Shop 1" } });
  });
  it("one location spread over two Google accounts is still one", () => {
    const two: Available = [...acct(loc("1")), { accountName: "accounts/2", displayName: "Other", truncated: false, locations: [] }];
    expect(planOwnerImport(two).kind).toBe("auto");
  });
  it("several: pick one", () => {
    const p = planOwnerImport(acct(loc("1"), loc("2"), loc("3")));
    expect(p.kind).toBe("pick");
    if (p.kind === "pick") expect(p.options.map((o) => o.locationName)).toEqual(["locations/1", "locations/2", "locations/3"]);
  });
  it("an unverified or already-active location is not an option", () => {
    expect(planOwnerImport(acct(loc("1"), loc("2", { hasVoiceOfMerchant: false }), loc("3", { alreadyImported: true }))).kind).toBe("auto");
  });
  it("a location that needs a re-link or can be moved here counts", () => {
    expect(planOwnerImport(acct(loc("1", { alreadyImported: true, needsRelink: true }))).kind).toBe("auto");
    expect(planOwnerImport(acct(loc("1", { alreadyImported: true, claim: "stale" }))).kind).toBe("auto");
  });
  it("a location held by another account that this Google account manages is never set up silently: pick, with moves set", () => {
    const p = planOwnerImport(acct(loc("1", { alreadyImported: true, claim: "google" })));
    expect(p.kind).toBe("pick");
    if (p.kind === "pick") expect(p.options).toEqual([expect.objectContaining({ locationName: "locations/1", moves: true })]);
  });
  it("none: says how many were left out and why", () => {
    expect(planOwnerImport([])).toEqual({ kind: "none", unverified: 0, here: 0, elsewhere: 0 });
    expect(planOwnerImport(acct(loc("1", { hasVoiceOfMerchant: false }), loc("2", { alreadyImported: true }), loc("3", { alreadyImported: true, importedWorkspace: { name: "Mine" } })))).toEqual({ kind: "none", unverified: 1, here: 1, elsewhere: 1 });
  });
  it("an unknown (null) verification state is kept", () => {
    expect(planOwnerImport(acct(loc("1", { hasVoiceOfMerchant: null }))).kind).toBe("auto");
  });
});

describe("owner first run helpers", () => {
  it("star rule: ask -> off, five -> 5, four_five -> 4 (never 1 to 3)", () => {
    expect([autoApproveMinStarsFor("ask"), autoApproveMinStarsFor("five"), autoApproveMinStarsFor("four_five")]).toEqual([null, 5, 4]);
  });
  it("client name: trimmed, at most 100 characters, never empty", () => {
    expect(clientNameFor("  Joe's Cafe ")).toBe("Joe's Cafe");
    expect(clientNameFor("x".repeat(150))).toHaveLength(100);
    expect(clientNameFor("   ")).toBe("My business");
  });
});

describe("first reply step text", () => {
  it("first name only; missing name is empty", () => {
    expect(firstName("Pat Reviewer")).toBe("Pat");
    expect(firstName("  Pat ")).toBe("Pat");
    expect(firstName(null)).toBe("");
  });
  it("excerpt cuts long reviews and leaves short ones", () => {
    expect(excerpt("short")).toBe("short");
    expect(excerpt(null)).toBe("");
    expect(excerpt("x".repeat(300))).toHaveLength(223);
  });
});

describe("importOutcome", () => {
  it("imported, relinked and reactivated carry on; taken_over carries on with a notice", () => {
    expect(importOutcome([{ result: "imported" }])).toEqual({ kind: "ok" });
    expect(importOutcome([{ result: "reactivated" }])).toEqual({ kind: "ok" });
    expect(importOutcome([{ result: "taken_over" }])).toEqual({ kind: "taken_over" });
  });
  it("each conflict reason has its own message", () => {
    expect(importOutcome([{ result: "conflict", reason: "other_account" }])).toMatchObject({ key: "result_conflict" });
    expect(importOutcome([{ result: "conflict", reason: "other_client", workspaceName: "Acme" }])).toMatchObject({ key: "result_conflict_other_client", values: { client: "Acme" } });
    expect(importOutcome([{ result: "conflict", reason: "lost_race" }])).toMatchObject({ key: "result_conflict_lost_race" });
    expect(importOutcome([{ result: "not_found" }])).toMatchObject({ kind: "problem", key: "result_not_found" });
  });
});

describe("resumeWelcome", () => {
  it("a new account with no client and no answer goes to the wizard", () => expect(resumeWelcome({ accountKind: null, clients: 0, locations: 0 })).toBe(true));
  it("an old account with clients is left alone", () => expect(resumeWelcome({ accountKind: null, clients: 2, locations: 0 })).toBe(false));
  it("own business with no location at all resumes", () => expect(resumeWelcome({ accountKind: "own_business", clients: 1, locations: 0 })).toBe(true));
  it("own business whose locations are inactive or taken over still reaches Home", () => expect(resumeWelcome({ accountKind: "own_business", clients: 1, locations: 1 })).toBe(false));
  it("agency and unknown answers never resume", () => {
    expect(resumeWelcome({ accountKind: "agency", clients: 0, locations: 0 })).toBe(false);
    expect(resumeWelcome({ accountKind: "unknown", clients: 0, locations: 0 })).toBe(false);
  });
});
