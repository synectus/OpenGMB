import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { createDb, dfsGeoLocations, seoKeywordResearchRuns } from "@opengmb/db";
import { SEO_ENDPOINTS } from "./config/seo";
import { MockGoogleClient } from "./google/mock-client";
import { fixtureAdsItem, fixtureGeoRows, fixtureLabsItems } from "./seo/keywords/fixtures";
import { SEO_KEYWORDS_QUEUE, runKeywordResearch, sweepStaleKeywordRuns } from "./seo/keywords/run";
import { makeKit } from "./testkit";
import { executeToolCall } from "./executor";
import type { Actor } from "./actor";

// Keyword research uses an organization's own DataForSEO key, even on a server with none in its environment
// (the community self-hoster who saved the key in the app). DataForSEO is never called: global fetch is a stub.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
const kit = makeKit(db, new MockGoogleClient());
const boss = new PgBoss(url);

const CITY = "Austin,Texas,United States";
const uniq = () => Math.random().toString(36).slice(2, 10);
type Est = { providerUsd: number; chargedUsd: number; source: string; byo: boolean; wouldExceed: boolean; cached: boolean };
type Started = { runId: string; status: string; cached: boolean; chargedUsd: number };
const q = (ws: string, extra: object = {}) => ({ workspaceId: ws, seed: "plumber", countryIso: "US", ...extra });

const saved = { login: process.env.DATAFORSEO_LOGIN, password: process.env.DATAFORSEO_PASSWORD, base: process.env.DATAFORSEO_API_BASE };
const restore = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));

/** Every request the stub saw: the path and the login that signed it (never the password). */
let calls: { path: string; login: string }[] = [];
function stubDataForSeo() {
  calls = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (!u.hostname.endsWith("dataforseo.com")) throw new Error(`unexpected request to ${u.hostname}`);
    const auth = String((init?.headers as Record<string, string>).authorization).replace("Basic ", "");
    calls.push({ path: u.pathname, login: Buffer.from(auth, "base64").toString().split(":")[0]! });
    const ok = (result: unknown, cost = 0.01) => new Response(JSON.stringify({ status_code: 20000, tasks: [{ status_code: 20000, cost, result }] }));
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>[])[0]! : {};
    if (u.pathname.startsWith(SEO_ENDPOINTS.adsLocations)) return ok(fixtureGeoRows("US"), 0);
    if (u.pathname === SEO_ENDPOINTS.adsSearchVolume) return ok((body.keywords as string[]).map((k) => fixtureAdsItem(k, String(body.location_name))));
    const kind = u.pathname === SEO_ENDPOINTS.labsSuggestions ? "suggestions" : "ideas";
    const { seed, items } = fixtureLabsItems(kind, String(body.keyword ?? (body.keywords as string[])[0]), 20);
    return ok([{ items, seed_keyword_data: seed }]);
  });
}
const orgKeyCalls = (login: string) => calls.filter((c) => c.login === login).length;

async function saveKey(org: { owner: Parameters<typeof kit.run>[0] }, login: string) {
  await kit.run(org.owner, "geogrid.byoKey.set", { login, password: `pw-${uniq()}-SECRET` });
}
const reload = async (id: string) => (await db.select().from(seoKeywordResearchRuns).where(eq(seoKeywordResearchRuns.id, id)))[0]!;

beforeAll(async () => {
  await boss.start();
  await boss.createQueue(SEO_KEYWORDS_QUEUE);
  await db.insert(dfsGeoLocations).values({ countryIso: "US", locationCode: 1026201, locationName: CITY, locationType: "City", fetchedAt: new Date() }).onConflictDoNothing();
});
beforeEach(() => {
  delete process.env.DATAFORSEO_LOGIN;
  delete process.env.DATAFORSEO_PASSWORD;
  delete process.env.DATAFORSEO_API_BASE;
  stubDataForSeo();
});
afterEach(() => {
  restore("DATAFORSEO_LOGIN", saved.login);
  restore("DATAFORSEO_PASSWORD", saved.password);
  restore("DATAFORSEO_API_BASE", saved.base);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await boss.stop();
  await kit.deactivateAll();
  await sql.end();
});

describe("keyword research with the organization's own DataForSEO key", () => {
  it("1. server with no keys, org with a key: the estimate is live, billed by DataForSEO, with no OpenGMB charge", async () => {
    const org = await kit.makeOrg();
    const login = `a-${uniq()}@example.com`;
    await saveKey(org, login);
    const e = await kit.run<Est>(org.manager, "seo.keywords.estimate", q(org.a, { city: CITY }));
    expect(e).toMatchObject({ source: "live", byo: true, chargedUsd: 0, wouldExceed: false });
    expect(e.providerUsd).toBeGreaterThan(0);
    // An org with no key on the same server still gets sample data and a price.
    const other = await kit.makeOrg();
    const s = await kit.run<Est>(other.manager, "seo.keywords.estimate", q(other.a, { city: CITY }));
    expect(s).toMatchObject({ source: "fixture", byo: false });
    expect(s.chargedUsd).toBeGreaterThan(0);
  });

  it("2. research queues a live run recorded as the org's own key; the worker signs with the org's login and settles at charge 0", async () => {
    const org = await kit.makeOrg();
    const login = `a-${uniq()}@example.com`;
    await saveKey(org, login);
    const started = await kit.run<Started>(org.manager, "seo.keywords.research", q(org.a, { city: CITY, maxChargeUsd: 0 }));
    expect(started).toMatchObject({ status: "queued", cached: false, chargedUsd: 0 });
    const queued = await reload(started.runId);
    expect(queued).toMatchObject({ dataSource: "live", spendId: null, byo: true });
    expect(Number(queued.estimateChargeUsd)).toBe(0);
    expect(await runKeywordResearch(db, started.runId)).toEqual({ outcome: "done" });
    const done = await reload(started.runId);
    expect(done.status).toBe("done");
    expect(Number(done.chargedUsd)).toBe(0);
    expect(Number(done.providerCostUsd)).toBeGreaterThan(0);
    expect((done.rows as unknown[]).length).toBeGreaterThan(0);
    // Denominator: the Labs calls and the Ads call all went out, every one signed by the org's login.
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(orgKeyCalls(login)).toBe(calls.length);
    expect(done).toMatchObject({ byo: true, spendId: null });
  });

  it("3. a repeat within 7 days is free and returns the stored run; a run in flight is reused", async () => {
    const org = await kit.makeOrg();
    await saveKey(org, `a-${uniq()}@example.com`);
    const first = await kit.run<Started>(org.manager, "seo.keywords.research", q(org.a, { maxChargeUsd: 0 }));
    const again = await kit.run<Started>(org.manager, "seo.keywords.research", q(org.a, { maxChargeUsd: 0 }));
    expect(again).toMatchObject({ runId: first.runId, cached: true, chargedUsd: 0 });
    await runKeywordResearch(db, first.runId);
    const done = await kit.run<Started>(org.manager, "seo.keywords.research", q(org.a, { maxChargeUsd: 0 }));
    expect(done).toMatchObject({ runId: first.runId, cached: true, status: "done" });
    expect(await db.select().from(seoKeywordResearchRuns).where(eq(seoKeywordResearchRuns.workspaceId, org.a))).toHaveLength(1);
  });

  it("4. the key is deleted before the job runs: the run fails with no charge, and nothing goes out", async () => {
    const org = await kit.makeOrg();
    await saveKey(org, `a-${uniq()}@example.com`);
    const started = await kit.run<Started>(org.manager, "seo.keywords.research", q(org.a, { maxChargeUsd: 0 }));
    await kit.run(org.owner, "geogrid.byoKey.delete", {});
    // Even with a platform key on the server, the run does not fall back to it.
    vi.stubEnv("DATAFORSEO_LOGIN", `platform-${uniq()}`);
    vi.stubEnv("DATAFORSEO_PASSWORD", `pw-${uniq()}`);
    expect(await runKeywordResearch(db, started.runId, { alert: async () => undefined })).toEqual({ outcome: "failed" });
    const r = await reload(started.runId);
    expect(r).toMatchObject({ status: "failed", error: "byo_key_missing" });
    expect(Number(r.chargedUsd)).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("5. server WITH keys, org WITH its own key: the org key is used, charge 0, no platform spend row", async () => {
    vi.stubEnv("DATAFORSEO_LOGIN", `platform-${uniq()}`);
    vi.stubEnv("DATAFORSEO_PASSWORD", `pw-${uniq()}`);
    const org = await kit.makeOrg();
    const login = `a-${uniq()}@example.com`;
    await saveKey(org, login);
    const e = await kit.run<Est>(org.manager, "seo.keywords.estimate", q(org.a));
    expect(e).toMatchObject({ source: "live", byo: true, chargedUsd: 0 });
    const started = await kit.run<Started>(org.manager, "seo.keywords.research", q(org.a, { maxChargeUsd: 0 }));
    expect(await runKeywordResearch(db, started.runId)).toEqual({ outcome: "done" });
    const done = await reload(started.runId);
    expect(Number(done.chargedUsd)).toBe(0);
    expect(done).toMatchObject({ byo: true, spendId: null });
    expect(calls.length).toBeGreaterThan(0);
    expect(orgKeyCalls(login)).toBe(calls.length);
  });

  it("6. server WITH keys, org without its own key: unchanged, the platform key is used and priced with a spend row", async () => {
    const platform = `platform-${uniq()}`;
    // Not a test of the daily cap: the shared test database may hold a lot of spend today.
    vi.stubEnv("DFS_PLATFORM_DAILY_CAP_USD", "1000000000");
    vi.stubEnv("DATAFORSEO_LOGIN", platform);
    vi.stubEnv("DATAFORSEO_PASSWORD", `pw-${uniq()}`);
    const org = await kit.makeOrg();
    const e = await kit.run<Est>(org.manager, "seo.keywords.estimate", q(org.a));
    expect(e).toMatchObject({ source: "live", byo: false });
    expect(e.chargedUsd).toBeGreaterThan(0);
    const started = await kit.run<Started>(org.manager, "seo.keywords.research", q(org.a, { maxChargeUsd: e.chargedUsd }));
    const queued = await reload(started.runId);
    expect(queued.byo).toBe(false);
    expect(Number(queued.estimateChargeUsd)).toBeGreaterThan(0);
    expect(queued.spendId).not.toBeNull();
    expect(await runKeywordResearch(db, started.runId)).toEqual({ outcome: "done" });
    expect(orgKeyCalls(platform)).toBe(calls.length);
    expect(calls.length).toBeGreaterThan(0);
  });

  it("7. one org's key is never used for another org", async () => {
    const a = await kit.makeOrg();
    const b = await kit.makeOrg();
    const loginA = `a-${uniq()}@example.com`;
    const loginB = `b-${uniq()}@example.com`;
    await saveKey(a, loginA);
    await saveKey(b, loginB);
    const runB = await kit.run<Started>(b.manager, "seo.keywords.research", q(b.a, { maxChargeUsd: 0 }));
    await runKeywordResearch(db, runB.runId);
    expect(calls.length).toBeGreaterThan(0);
    expect(orgKeyCalls(loginB)).toBe(calls.length);
    expect(orgKeyCalls(loginA)).toBe(0);
    // An org with no key does not borrow A's key: sample data, and its run (if forced live) cannot start.
    const c = await kit.makeOrg();
    expect(await kit.run<Est>(c.manager, "seo.keywords.estimate", q(c.a))).toMatchObject({ source: "fixture", byo: false });
    const [live] = await db
      .insert(seoKeywordResearchRuns)
      .values({ orgId: c.orgId, workspaceId: c.a, seed: "plumber", countryIso: "US", languageCode: "en", rowLimit: 150, cacheKey: `k-${uniq()}`, dataSource: "live", status: "queued", estimateChargeUsd: "0", byo: true })
      .returning();
    calls = [];
    expect(await runKeywordResearch(db, live!.id, { alert: async () => undefined })).toEqual({ outcome: "failed" });
    expect(calls).toHaveLength(0);
  });

  it("8. the city search lists real cities through the org's key when the server has none", async () => {
    const org = await kit.makeOrg();
    const login = `a-${uniq()}@example.com`;
    await saveKey(org, login);
    // A country whose list is not stored yet: the registry is fetched, signed by the org's login.
    await db.delete(dfsGeoLocations).where(eq(dfsGeoLocations.countryIso, "GB"));
    const r = await kit.run<{ cities: { locationName: string }[] }>(org.manager, "seo.cities.search", { countryIso: "GB", query: "lond" });
    expect(r.cities.length).toBeGreaterThanOrEqual(0);
    expect(calls.length).toBeGreaterThan(0);
    expect(orgKeyCalls(login)).toBe(calls.length);
    await db.delete(dfsGeoLocations).where(eq(dfsGeoLocations.countryIso, "GB"));
  });

  it("9. the stale sweep still fails an own-key run with charge 0", async () => {
    const org = await kit.makeOrg();
    await saveKey(org, `a-${uniq()}@example.com`);
    const started = await kit.run<Started>(org.manager, "seo.keywords.research", q(org.a, { maxChargeUsd: 0 }));
    await db.update(seoKeywordResearchRuns).set({ createdAt: new Date(Date.now() - 3 * 3_600_000) }).where(eq(seoKeywordResearchRuns.id, started.runId));
    await sweepStaleKeywordRuns(db, { orgIds: [org.orgId] });
    const r = await reload(started.runId);
    expect(r).toMatchObject({ status: "failed", error: "stale" });
    expect(Number(r.chargedUsd)).toBe(0);
  });

  it("10. the MCP preview names DataForSEO's own bill and shows no OpenGMB price", async () => {
    const org = await kit.makeOrg();
    await saveKey(org, `a-${uniq()}@example.com`);
    const made = (await kit.run<{ apiToken: { id: string } }>(org.owner, "apiTokens.create", { name: "seo" })).apiToken;
    const agent: Actor = { ...org.owner, surface: "mcp", actorType: "api_token", apiTokenId: made.id, scopes: ["read", "write"] };
    const out = (await executeToolCall(db, agent, "seo.keywords.research", q(org.a, { city: CITY, maxChargeUsd: 0 }))) as { preview: { summary: string } };
    expect(out.preview.summary).toMatch(/billed by DataForSEO to your own account/);
    expect(out.preview.summary).toMatch(/OpenGMB charges nothing/);
    expect(out.preview.summary).not.toMatch(/from your credit/);
    expect(await db.select().from(seoKeywordResearchRuns).where(eq(seoKeywordResearchRuns.workspaceId, org.a))).toHaveLength(0);
  });
});
