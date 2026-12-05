import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { aiUsage, auditLog, createDb, profileSnapshots, searchKeywordsMonthly } from "@opengmb/db";
import { MockGoogleClient } from "./google/mock-client";
import { codeOf, makeKit, type Org, finalTagged } from "./testkit";
import { AiProviderError, setAiTestOverrides, type AiModel } from "./ai/model";
import { retryFailure } from "./ai/draft";
import { AI_BLOCKS } from "./ai/clean-output";
import { AccessError } from "./actor";
import { CreditExhaustedError } from "./billing";
import { PROFILE_LIMITS } from "./config/profile-limits";
import { lastCompleteMonth } from "./performance/dates";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql: pg } = createDb(url);
const kit = makeKit(db, new MockGoogleClient());
const { run } = kit;

const BUSINESS_MAX = PROFILE_LIMITS.descriptionMaxChars.limit;
const SERVICE_MAX = PROFILE_LIMITS.serviceDescriptionMaxChars.limit;
const CANARY_IN = "ZQXCANARYSOURCE";
const CANARY_OUT = "ZQXCANARYOUTPUT";

let org: Org;
let other: Org;
let loc: Awaited<ReturnType<Org["mkLoc"]>>;
let bare: Awaited<ReturnType<Org["mkLoc"]>>;
beforeAll(async () => {
  org = await kit.makeOrg();
  other = await kit.makeOrg();
  loc = await org.mkLoc(org.a);
  bare = await org.mkLoc(org.a);
  const month = `${lastCompleteMonth(new Date())}-01`;
  const row = (keyword: string, value: number | null, threshold: number | null) => ({
    orgId: org.orgId, locationId: loc.row.id, month, keyword, value, threshold,
  });
  await db.insert(searchKeywordsMonthly).values([
    row("emergency dentist", 90, null),
    row("teeth whitening", 60, null),
    row("invisalign", 40, null),
    row("dental implants", 30, null),
    row("root canal", 20, null),
    row("cheap braces", 10, null),
    row("hidden term", null, 15), // Google hid the count: never offered
  ]);
});
afterAll(async () => {
  setAiTestOverrides({});
  vi.unstubAllGlobals();
  await kit.deactivateAll();
  await pg.end();
});

const calls: { system: string; user: string }[] = [];
/** Answers by call index (the last one repeats) and records what it was sent. */
const fake =
  (answers: string[]): AiModel =>
  async (req) => {
    calls.push({ system: req.system, user: req.user });
    return { text: answers[Math.min(calls.length - 1, answers.length - 1)]!, inputTokens: 100, outputTokens: 50 };
  };
const useModel = (m: AiModel) => setAiTestOverrides({ model: finalTagged(m), env: { AI_MONTHLY_BUDGET_USD: "1000" } });
const usage = (workspaceId: string) => db.select().from(aiUsage).where(eq(aiUsage.workspaceId, workspaceId));
const chars = (s: string | null) => Array.from(s ?? "").length;

type Out = {
  status: string; draft: string | null; blockedRuleIds: string[]; warningRuleIds: string[];
  retried: boolean; truncated: boolean; maxChars: number; costMicroUsd: number;
  keywordsConsidered: string[]; keywordsIncluded: string[]; notes: string[];
};
const business = (extra: Record<string, unknown> = {}, actor = org.manager, locationId = loc.row.id) =>
  run<Out>(actor, "ai.draftBusinessDescription", { locationId, ...extra });
const service = (extra: Record<string, unknown> = {}, actor = org.manager) =>
  run<Out>(actor, "ai.draftServiceDescription", { locationId: loc.row.id, serviceName: "Teeth cleaning", ...extra }, );

/** n characters of plain sentences, each ending with a full stop. */
const sentences = (n: number) => {
  let s = "";
  while (s.length < n) s += "We care for families in town. ";
  return s.trim();
};

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal("fetch", () => {
    throw new Error("the real network must never be reached in tests");
  });
});

describe("ai.draftBusinessDescription", () => {
  it("a draft within the limit takes one call, is metered and audited without any text", async () => {
    useModel(fake([`We are a friendly dental clinic. ${CANARY_OUT}`]));
    const before = (await usage(org.a)).length;
    const r = await business({ currentDescription: `Old text ${CANARY_IN}` });
    expect(r.status).toBe("ok");
    expect(r.draft).toContain(CANARY_OUT);
    expect(r.maxChars).toBe(BUSINESS_MAX);
    expect(r.retried).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.system).toContain(`at most ${BUSINESS_MAX} characters`);
    const rows = await usage(org.a);
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toMatchObject({ action: "ai.draftText", purpose: "description" });
    const audit = await kit.auditRows(org.orgId, "ai.draft");
    expect(audit.at(-1)!.after).toMatchObject({ purpose: "description", attempts: 1, truncated: false, status: "ok" });
    const all = JSON.stringify(await db.select().from(auditLog).where(eq(auditLog.orgId, org.orgId)));
    expect(all).not.toContain(CANARY_IN);
    expect(all).not.toContain(CANARY_OUT);
  });

  it("over-limit text is retried once with a stricter instruction and the shorter answer is used", async () => {
    useModel(fake([sentences(BUSINESS_MAX + 200), sentences(500)]));
    const before = (await usage(org.a)).length;
    const r = await business();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.system).toContain("hard limit is 750");
    expect(calls[0]!.system).not.toContain("hard limit");
    expect(r.retried).toBe(true);
    expect(r.truncated).toBe(false);
    expect(r.status).toBe("ok");
    expect(chars(r.draft)).toBeLessThanOrEqual(BUSINESS_MAX);
    expect(chars(r.draft)).toBeGreaterThan(400);
    // both calls are metered
    expect((await usage(org.a)).length).toBe(before + 2);
    expect(r.costMicroUsd).toBeGreaterThan(0);
  });

  it("still over after the retry: cut at a sentence boundary under the limit, never returned over", async () => {
    useModel(fake([sentences(BUSINESS_MAX + 300), sentences(BUSINESS_MAX + 300)]));
    const r = await business();
    expect(calls).toHaveLength(2);
    expect(r.retried).toBe(true);
    expect(r.truncated).toBe(true);
    expect(r.status).toBe("ok");
    expect(chars(r.draft)).toBeLessThanOrEqual(BUSINESS_MAX);
    expect(r.draft!.endsWith("town.")).toBe(true);
  });

  it("FX5: the retry failing (provider down) keeps the first call metered and returns blocked, not an error; attempts stays 1", async () => {
    let n = 0;
    useModel(async (req) => {
      calls.push({ system: req.system, user: req.user });
      if (++n === 2) throw new AiProviderError("provider down", 529);
      return { text: sentences(BUSINESS_MAX + 200), inputTokens: 100, outputTokens: 50 };
    });
    const before = (await usage(org.a)).length;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await business();
    log.mockRestore();
    expect(r).toMatchObject({ status: "blocked", draft: null, blockedRuleIds: ["AI.stopped"] });
    expect((await usage(org.a)).length).toBe(before + 1);
    const audit = await kit.auditRows(org.orgId, "ai.draft");
    expect(audit.at(-1)!.after).toMatchObject({ attempts: 1, status: "blocked" });
  });

  it("FX5: a monthly cap that stops the retry keeps the first call and says so (AI.budget), not 'stopped'", async () => {
    useModel(async (req) => {
      calls.push({ system: req.system, user: req.user });
      return { text: sentences(BUSINESS_MAX + 200), inputTokens: 100, outputTokens: 600_000 }; // 300_010 micro-USD
    });
    await run(org.owner, "aiUsage.setClientCap", { workspaceId: org.a, monthlyCapUsd: 0.3005 });
    const before = (await usage(org.a)).length;
    try {
      const r = await business();
      expect(r).toMatchObject({ status: "blocked", draft: null, blockedRuleIds: ["AI.budget"] });
      expect(calls).toHaveLength(1);
      expect((await usage(org.a)).length).toBe(before + 1);
    } finally {
      await run(org.owner, "aiUsage.setClientCap", { workspaceId: org.a, monthlyCapUsd: null });
    }
  });

  it("FX5: retryFailure maps budget, credit and provider failures, and rethrows anything else", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(retryFailure(new AccessError("FORBIDDEN", "AI_BUDGET_EXCEEDED: x"))).toBe(AI_BLOCKS.budget);
    expect(retryFailure(new CreditExhaustedError(2, 1))).toBe(AI_BLOCKS.credit);
    expect(retryFailure(new AiProviderError("down", 529))).toBe(AI_BLOCKS.stopped);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).not.toContain("down");
    expect(() => retryFailure(new Error("db exploded"))).toThrow("db exploded");
    log.mockRestore();
  });

  it("FX5: a retry that answers with notes is blocked (AI.notes) and both calls stay metered", async () => {
    useModel(fake([sentences(BUSINESS_MAX + 200), "Wait, rules: no links (none used). Let me check."]));
    const before = (await usage(org.a)).length;
    const r = await business();
    expect(r).toMatchObject({ status: "blocked", draft: null, blockedRuleIds: ["AI.notes"] });
    expect(calls).toHaveLength(2);
    expect((await usage(org.a)).length).toBe(before + 2);
  });

  it("a link in the model output is blocked and no text comes back", async () => {
    useModel(fake([`Visit https://clinic.example.test for more. ${CANARY_OUT}`]));
    const r = await business();
    expect(r.status).toBe("blocked");
    expect(r.draft).toBeNull();
    expect(r.blockedRuleIds).toContain("U7.url");
    expect(JSON.stringify(r)).not.toContain(CANARY_OUT);
  });

  it("an em dash is removed; a banned style word is a U8.style warning, not a block", async () => {
    useModel(fake(["We are a clinic — a comprehensive dental practice."]));
    const r = await business();
    expect(r.status).toBe("ok");
    expect(r.draft).not.toContain("—");
    expect(r.draft).toContain("clinic, a");
    expect(r.warningRuleIds).toContain("U8.style");
  });

  it("offers the top stored keywords (hidden ones never) and reports which the draft includes", async () => {
    useModel(fake(["Our emergency dentist team also does invisalign and teeth whitening."]));
    const r = await business();
    expect(r.keywordsConsidered).toEqual([
      "emergency dentist", "teeth whitening", "invisalign", "dental implants", "root canal", "cheap braces",
    ]);
    expect(r.keywordsIncluded).toEqual(["emergency dentist", "teeth whitening", "invisalign"]);
    expect(calls[0]!.user).toContain("emergency dentist; teeth whitening");
    expect(calls[0]!.user).not.toContain("hidden term");
    expect(calls[0]!.user).toContain("cheap braces");
    expect(calls[0]!.user).toContain("Use at most three, each once");
  });

  it("a location with no stored keywords still drafts, with an empty report", async () => {
    useModel(fake(["We are a friendly clinic."]));
    const r = await business({}, org.manager, bare.row.id);
    expect(r.status).toBe("ok");
    expect(r.keywordsConsidered).toEqual([]);
    expect(r.keywordsIncluded).toEqual([]);
    expect(calls[0]!.user).not.toContain("Search terms");
  });

  it("uses the brand voice tone and banned words but not the reply sign-off", async () => {
    useModel(fake(["We are a clinic."]));
    await run(org.manager, "aiVoice.update", {
      workspaceId: org.a, tone: "calm and kind", bannedWords: ["gentle"], signOff: "The Team",
    });
    await business();
    const sys = calls[0]!.system;
    expect(sys).toContain("calm and kind");
    expect(sys).toContain("gentle");
    expect(sys).not.toContain("The Team");
  });

  it("needs profile:edit and review:draft, and stays inside the organization", async () => {
    useModel(fake(["We are a clinic."]));
    expect(await codeOf(business({}, org.viewerA))).toBe("FORBIDDEN");
    expect(await codeOf(business({}, other.manager))).toBe("NOT_FOUND");
    expect((await business({}, org.owner)).status).toBe("ok");
  });

  it("is refused before the model is called when the client's AI limit is reached", async () => {
    const m = vi.fn(fake(["We are a clinic."]));
    useModel(m);
    await run(org.owner, "aiUsage.setClientCap", { workspaceId: org.a, monthlyCapUsd: 0 });
    await expect(business()).rejects.toThrow(/this client's monthly AI limit/);
    expect(m).not.toHaveBeenCalled();
    await run(org.owner, "aiUsage.setClientCap", { workspaceId: org.a, monthlyCapUsd: null });
  });
});

describe("ai.draftServiceDescription", () => {
  it("drafts within the service limit, metered and audited without text", async () => {
    useModel(fake([`A thorough clean that keeps teeth healthy. ${CANARY_OUT}`]));
    const before = (await usage(org.a)).length;
    const r = await service({ categoryName: "Dentist", currentDescription: CANARY_IN });
    expect(r.status).toBe("ok");
    expect(r.maxChars).toBe(SERVICE_MAX);
    expect(calls[0]!.user).toContain("Service: Teeth cleaning");
    expect(calls[0]!.system).toContain(`at most ${SERVICE_MAX} characters`);
    expect((await usage(org.a)).length).toBe(before + 1);
    expect((await usage(org.a)).at(-1)).toMatchObject({ purpose: "service_description" });
    const all = JSON.stringify(await db.select().from(auditLog).where(eq(auditLog.orgId, org.orgId)));
    expect(all).not.toContain(CANARY_IN);
    expect(all).not.toContain(CANARY_OUT);
    expect(JSON.stringify(r)).not.toContain("keywords");
  });

  it("over-limit text is retried once, then cut at a sentence end under the limit", async () => {
    useModel(fake([sentences(SERVICE_MAX + 400), sentences(SERVICE_MAX + 400)]));
    const r = await service();
    expect(calls).toHaveLength(2);
    expect(r.retried).toBe(true);
    expect(r.truncated).toBe(true);
    expect(chars(r.draft)).toBeLessThanOrEqual(SERVICE_MAX);
    expect(r.draft!.endsWith("town.")).toBe(true);
  });

  it("blocks a link, removes an em dash, and warns on a banned word", async () => {
    useModel(fake(["Book at https://clinic.example.test now."]));
    const blocked = await service();
    expect(blocked.status).toBe("blocked");
    expect(blocked.draft).toBeNull();
    expect(blocked.blockedRuleIds).toContain("U7.url");
    useModel(fake(["A robust clean — done by our team."]));
    const ok = await service();
    expect(ok.draft).not.toContain("—");
    expect(ok.warningRuleIds).toContain("U8.style");
  });

  it("needs profile:edit and review:draft", async () => {
    useModel(fake(["A clean."]));
    expect(await codeOf(service({}, org.viewerA))).toBe("FORBIDDEN");
    expect(await codeOf(service({}, other.manager))).toBe("NOT_FOUND");
  });
});


/**
 * FX14 eval fixture: the production case of 2026-12-05 (an auto body shop in southwest Houston whose description named its
 * services, 21 years, in-house ADAS calibration, free estimates, insurance help, 24/7 towing and Spanish), with a made-up name.
 * The model is a fake; what is checked is the prompt the server builds from its own data when the caller passes nothing.
 */
describe("FX14: SEO-aware description drafts", () => {
  const CURRENT =
    "Family owned for 21 years. Free estimates, insurance claim help, in-house ADAS calibration, 24/7 towing. Se habla espa\u00f1ol.";
  let shop: Awaited<ReturnType<Org["mkLoc"]>>;
  beforeAll(async () => {
    shop = await org.mkLoc(org.a, { title: "Lone Star Collision", addressSummary: "5400 Bissonnet St, Houston, TX 77081" });
    const month = `${lastCompleteMonth(new Date())}-01`;
    const kw = (keyword: string, value: number) => ({ orgId: org.orgId, locationId: shop.row.id, month, keyword, value, threshold: null });
    await db.insert(searchKeywordsMonthly).values([
      kw("lone star", 500), // brand
      kw("lone star collision houston", 400), // brand plus a city
      kw("lone star body shop", 300), // brand plus a service
      kw("collision repair houston", 90),
      kw("auto body shop near me", 80),
      kw("adas calibration", 30),
    ]);
    const free = (displayName: string, description?: string) => ({
      freeFormServiceItem: { category: "categories/gcid:auto_body_shop", label: { displayName, ...(description ? { description } : {}) } },
    });
    await db.insert(profileSnapshots).values({
      orgId: org.orgId,
      locationId: shop.row.id,
      source: "nightly",
      hash: "fx14-fixture",
      data: {
        fields: {
          description: CURRENT,
          categories: {
            primaryCategory: { name: "categories/gcid:auto_body_shop" },
            additionalCategories: [{ name: "categories/gcid:collision_repair" }, { name: "categories/gcid:towing_service" }],
          },
          serviceItems: [
            free("Collision repair", "Dent, crease and panel repair for every make."),
            free("ADAS calibration", "In-house camera and sensor calibration after a repair."),
            free("24/7 towing"),
          ],
          serviceArea: { businessType: "CUSTOMER_AND_BUSINESS_LOCATION", places: { placeInfos: [{ placeName: "Bellaire, TX", placeId: "p1" }, { placeName: "Sugar Land, TX", placeId: "p2" }] } },
          openingDate: { year: 2003 },
          storefrontAddress: { regionCode: "US", locality: "Houston", sublocality: "Southwest Houston", administrativeArea: "TX" },
        },
        attributes: { "attributes/language_spoken_spanish": { values: [true] }, "attributes/has_wifi": { values: [false] } },
      },
    });
  });

  const OK = "<final>We are an auto body shop in Houston, Texas.</final><notes>\n- Named the category and city first.\n- Used collision repair houston once.\n- Kept free estimates and towing from the current text.\n</notes>";

  it("with nothing passed, the prompt carries the facts the server gathered itself", async () => {
    useModel(fake([OK]));
    await business({}, org.manager, shop.row.id);
    const user = calls[0]!.user;
    expect(user).toContain("Business: Lone Star Collision");
    expect(user).toContain("Main category: auto body shop");
    expect(user).toContain("Other categories: collision repair; towing service");
    expect(user).toContain("Located in: Southwest Houston, Houston");
    expect(user).toContain("Areas served: Bellaire, TX; Sugar Land, TX");
    expect(user).toContain("Opening year (as set on the profile): 2003");
    expect(user).toContain("- ADAS calibration: In-house camera and sensor calibration");
    expect(user).toContain("language spoken spanish");
    expect(user).not.toContain("has wifi");
    expect(user).toContain(CURRENT);
    expect(user).toContain("collision repair houston; auto body shop near me; adas calibration");
  });

  it("search terms that are only the business name are never offered", async () => {
    useModel(fake([OK]));
    const r = await business({}, org.manager, shop.row.id);
    expect(r.keywordsConsidered).toEqual(["collision repair houston", "auto body shop near me", "adas calibration"]);
    expect(calls[0]!.user).not.toMatch(/lone star(;|\n)/);
    expect(calls[0]!.user).not.toMatch(/lone star (collision|body)/);
  });

  it("the system prompt holds the SEO structure rules, the Google limits and the notes instruction", async () => {
    useModel(fake([OK]));
    await business({}, org.manager, shop.row.id);
    const sys = calls[0]!.system;
    expect(sys).toContain("first sentence says what the business is, using its main category, and the city or area");
    expect(sys).toContain("Keep every real differentiator the owner already wrote");
    expect(sys).toContain("never work out or invent years, awards, licences, prices or claims");
    expect(sys).toContain("no links, no all-capital promotion, no prices, offers or discounts");
    expect(sys).toContain("one plain call to action");
    expect(sys).toContain("use at most three of them, each once");
    expect(sys).toContain("Aim for between 562 and 700 characters");
    expect(sys).toContain("between <notes> and </notes>");
    expect(sys).toContain("Never put notes inside <final>");
  });

  it("caller-passed facts override or add to the server's", async () => {
    useModel(fake([OK]));
    await business({ categories: ["Body shop"], services: ["Wheel alignment", "adas calibration"], currentDescription: "Caller text" }, org.manager, shop.row.id);
    const user = calls[0]!.user;
    expect(user).toContain("Main category: Body shop");
    expect(user).not.toContain("Main category: auto body shop");
    expect(user).toContain("Caller text");
    expect(user).not.toContain("Family owned for 21 years");
    expect(user).toContain("- Wheel alignment");
    expect(user).toContain("- ADAS calibration: In-house camera"); // one entry, our spelling and description
    expect(user).toContain("- Collision repair: Dent");
  });

  it("returns the notes apart from the draft, and the draft holds no notes", async () => {
    useModel(fake([OK]));
    const r = await business({}, org.manager, shop.row.id);
    expect(r.status).toBe("ok");
    expect(r.draft).toBe("We are an auto body shop in Houston, Texas.");
    expect(r.notes).toEqual([
      "Named the category and city first.",
      "Used collision repair houston once.",
      "Kept free estimates and towing from the current text.",
    ]);
  });

  it("keywordsIncluded is computed from the final text, not from the notes", async () => {
    useModel(fake(["<final>We fix cars in Houston.</final><notes>\n- Used adas calibration.\n</notes>"]));
    const r = await business({}, org.manager, shop.row.id);
    expect(r.keywordsIncluded).toEqual([]);
    expect(r.notes).toEqual(["Used adas calibration."]);
  });

  it("a location with no stored profile snapshot still drafts from what the server has (name, city from the address)", async () => {
    const fresh = await org.mkLoc(org.a, { title: "Fresh Garage", addressSummary: "1 Main St, Leeds, LS1 4AB" });
    useModel(fake([OK]));
    const r = await business({}, org.manager, fresh.row.id);
    expect(r.status).toBe("ok");
    expect(calls[0]!.user).toContain("Business: Fresh Garage");
    expect(calls[0]!.user).toContain("Located in: Leeds");
    expect(calls[0]!.user).not.toContain("Services:");
  });

  it("an answer without a notes tag still drafts, with no notes", async () => {
    useModel(fake(["We are an auto body shop in Houston."]));
    const r = await business({}, org.manager, shop.row.id);
    expect(r.status).toBe("ok");
    expect(r.notes).toEqual([]);
  });

  it("notes written inside the draft are blocked (AI.notes) and nothing comes back", async () => {
    useModel(fake(["<final>We fix cars in Houston.\n<notes>- Used the city.</notes></final>"]));
    const r = await business({}, org.manager, shop.row.id);
    expect(r).toMatchObject({ status: "blocked", draft: null, notes: [], blockedRuleIds: ["AI.notes"] });
  });

  it("notes have em dashes replaced and are not logged or audited", async () => {
    useModel(fake([`<final>We fix cars in Houston.</final><notes>\n- Kept towing \u2014 it was in the current text. ${CANARY_OUT}\n</notes>`]));
    const r = await business({}, org.manager, shop.row.id);
    expect(r.notes[0]).toContain("towing, it was");
    const all = JSON.stringify(await db.select().from(auditLog).where(eq(auditLog.orgId, org.orgId)));
    expect(all).not.toContain(CANARY_OUT);
  });

  it("the service description shares the builder and returns notes too", async () => {
    useModel(fake(["<final>We repair dents on every make.</final><notes>\n- Kept it to one sentence.\n</notes>"]));
    const r = await service({ serviceName: "Dent repair" });
    expect(r.status).toBe("ok");
    expect(r.notes).toEqual(["Kept it to one sentence."]);
  });

  it("notes written into the draft as bullet lines or a Notes: heading are blocked (AI.notes)", async () => {
    for (const leaked of [
      "<final>We fix cars in Houston.\n- Used the city.\n- Kept towing.</final>",
      "<final>We fix cars in Houston.\n\u2022 Used the city.\n\u2022 Kept towing.</final>",
      "<final>We fix cars in Houston.\n\nNotes: used the city.</final>",
      "<final>We fix cars in Houston.\nWhy: city first.</final>",
    ]) {
      useModel(fake([leaked]));
      const r = await business({}, org.manager, shop.row.id);
      expect(r, leaked).toMatchObject({ status: "blocked", draft: null, blockedRuleIds: ["AI.notes"] });
    }
  });

  it("a draft cut to fit drops the notes written for the longer text and says so; the retry replaces the length target", async () => {
    const long = `<final>${sentences(BUSINESS_MAX + 300)}</final><notes>\n- Used every service.\n</notes>`;
    useModel(fake([long, long]));
    const r = await business({}, org.manager, shop.row.id);
    expect(r.truncated).toBe(true);
    expect(r.notes).toEqual(["Shortened to fit the 750 character limit."]);
    expect(calls[1]!.system).toContain("This replaces any earlier length target");
  });

  it("the shortened note follows the brand voice language (Spanish, Hindi), English otherwise", async () => {
    const long = `<final>${sentences(BUSINESS_MAX + 300)}</final>`;
    const noteFor = async (language: string) => {
      await run(org.manager, "aiVoice.update", { workspaceId: org.a, language });
      useModel(fake([long, long]));
      return (await business({}, org.manager, shop.row.id)).notes;
    };
    try {
      expect(await noteFor("Spanish")).toEqual(["Se acort\u00f3 para ajustarse al l\u00edmite de 750 caracteres."]);
      expect((await noteFor("hi"))[0]).toContain("750");
      expect((await noteFor("hi"))[0]).not.toContain("Shortened");
      expect(await noteFor("Klingon")).toEqual(["Shortened to fit the 750 character limit."]);
    } finally {
      await run(org.manager, "aiVoice.update", { workspaceId: org.a, language: "" });
    }
  });
});
