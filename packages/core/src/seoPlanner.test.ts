import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { auditLog, createDb, dfsGeoLocations, profileSnapshots, seoRuns } from "@opengmb/db";
import type { Actor } from "./actor";
import { executeToolCall } from "./executor";
import { MockGoogleClient } from "./google/mock-client";
import { SEO_KEYWORDS } from "./config/seo";
import { fixtureGeoRows } from "./seo/keywords/fixtures";
import { fixtureKeywordTransport, type SeoRunTransport } from "./seo/keywords/transport";
import { SEO_RUNS_QUEUE, runSeoJob } from "./seo/runs/run";
import { codeOf, makeKit } from "./testkit";

// SEO4: the service x city planner: price, run, read, repeat. Fixture source and own key; no live calls.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
const kit = makeKit(db, new MockGoogleClient());
const boss = new PgBoss(url);
beforeAll(async () => {
  await boss.start();
  await boss.createQueue(SEO_RUNS_QUEUE);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await boss.stop();
  await kit.deactivateAll();
  await sql.end();
});

type Cell = { service: string; city: string; keyword: string; sent: boolean; volume: number | null; cpc: number | null };
type Run = { runId: string; status: string; note: string | null; chargedUsd: number | null };
type Got = {
  location: { id: string; title: string };
  seeds: { services: string[]; categories: string[]; serviceAreas: { placeName: string; match: string | null }[] };
  selection: { services: string[]; cities: string[]; keywords: string[]; cells: Cell[] } | null;
  latest: (Run & { cached: boolean; services: string[]; cells: Cell[] }) | null;
  pending: { runId: string } | null;
  failed: { runId: string } | null;
  history: Run[];
  quote: { chargedUsd: number; cached: boolean; source: string; byo: boolean } | null;
};
type Started = { runId: string; status: string; cached: boolean; chargedUsd: number };

const CITIES = fixtureGeoRows("US").filter((g) => (SEO_KEYWORDS.cityTypes as readonly string[]).includes(g.location_type)).map((g) => g.location_name);
const SERVICES = ["Water heater repair", "Drain cleaning", "Leak detection", "Pipe repair", "Sewer line", "Clogged toilet", "Faucet installation", "Garbage disposal", "Burst pipe", "Gas line"];
const AREAS = ["Austin, TX, USA", "Dallas, TX, USA", "New York, NY, USA", "Travis County, TX, USA", "Austin TX, TX, USA"];
const free = (n: string) => ({ freeFormServiceItem: { category: "categories/gcid:plumber", label: { displayName: n } } });
async function seed(org: Awaited<ReturnType<typeof kit.makeOrg>>, extra: { services?: string[]; areas?: string[] } = {}) {
  const loc = await org.mkLoc(org.a, { title: "Riverside Plumbing" });
  await db.insert(profileSnapshots).values({
    orgId: org.orgId, locationId: loc.row.id, source: "manual", hash: `h-${Math.random()}`,
    data: {
      fields: {
        serviceItems: (extra.services ?? SERVICES).map(free),
        categories: { primaryCategory: { name: "categories/gcid:plumber" } },
        serviceArea: { businessType: "CUSTOMER_LOCATION_ONLY", places: { placeInfos: (extra.areas ?? AREAS).map((n, i) => ({ placeName: n, placeId: `p${i}` })) } },
      },
      attributes: {},
    },
  });
  return loc.row.id;
}
const get = (a: Actor, locationId: string, extra: object = {}) => kit.run<Got>(a, "seo.planner.get", { locationId, countryIso: "US", ...extra });
const mcpAgent = async (org: Awaited<ReturnType<typeof kit.makeOrg>>): Promise<Actor> => {
  const made = (await kit.run<{ apiToken: { id: string } }>(org.owner, "apiTokens.create", { name: "seo4" })).apiToken;
  return { ...org.owner, surface: "mcp", actorType: "api_token", apiTokenId: made.id, scopes: ["read", "write"] };
};
const counting = () => {
  const fx = fixtureKeywordTransport();
  const log: { keywords: string[]; locationCode?: number }[] = [];
  const t: SeoRunTransport = { ...fx, adsVolume: async (q) => (log.push({ keywords: q.keywords, locationCode: q.locationCode }), fx.adsVolume(q)) };
  return { t, log };
};
const runsOf = (workspaceId: string) => db.select().from(seoRuns).where(eq(seoRuns.workspaceId, workspaceId));
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);

describe("SEO4 service x city planner", () => {
  it("1. get reads services, the category and service areas matched to cities; the selection is 11 services x 5 cities; fixture quote", async () => {
    const org = await kit.makeOrg();
    const id = await seed(org);
    const g = await get(org.manager, id);
    expect(g.seeds.services).toHaveLength(10);
    expect(g.seeds.categories).toEqual(["Plumber"]);
    expect(g.seeds.serviceAreas.map((a) => a.match)).toEqual(["Austin,Texas,United States", "Dallas,Texas,United States", "New York,New York,United States", "Travis County,Texas,United States", "Austin TX,Texas,United States"]);
    expect(g.selection!.services).toHaveLength(11);
    expect(g.selection!.cities).toHaveLength(5);
    expect(g.selection!.cells).toHaveLength(55);
    expect(g.quote).toMatchObject({ source: "fixture", cached: false });
    expect(g.latest).toBeNull();
  });

  it("2. done when (fixture): 10 services x 5 cities is ONE provider task, 50 cells with a number, and the result reopens free", async () => {
    const org = await kit.makeOrg();
    const id = await seed(org);
    const q = (await get(org.manager, id, { services: SERVICES, cities: CITIES.slice(0, 5) })).quote!;
    const r = await kit.run<Started>(org.manager, "seo.planner.run", { locationId: id, countryIso: "US", services: SERVICES, cities: CITIES.slice(0, 5), maxChargeUsd: q.chargedUsd });
    expect(r).toMatchObject({ status: "queued", cached: false });
    const { t, log } = counting();
    expect(await runSeoJob(db, r.runId, { transport: t })).toEqual({ outcome: "done" });
    const g = await get(org.manager, id);
    console.log("planner provider tasks", log.length, "cells", g.latest!.cells.length);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ locationCode: 2840 });
    expect(log[0]!.keywords).toHaveLength(50);
    expect(g.latest!.cells).toHaveLength(50);
    expect(g.latest!.cells.every((c) => typeof c.volume === "number")).toBe(true);
    expect(g.latest!.cached).toBe(true);
    expect(g.pending).toBeNull();
  });

  it("3. an identical run, in another order too, is the stored run at $0 with zero new tasks; at 8 days it is a new run", async () => {
    const org = await kit.makeOrg();
    const id = await seed(org);
    const input = { locationId: id, countryIso: "US", services: SERVICES.slice(0, 3), cities: CITIES.slice(0, 2) };
    const first = await kit.run<Started>(org.manager, "seo.planner.run", { ...input, maxChargeUsd: 5 });
    const { t, log } = counting();
    await runSeoJob(db, first.runId, { transport: t });
    expect(await kit.run<Started>(org.manager, "seo.planner.run", { ...input, maxChargeUsd: 0 })).toMatchObject({ runId: first.runId, cached: true, chargedUsd: 0 });
    expect(await kit.run<Started>(org.manager, "seo.planner.run", { ...input, services: [...input.services].reverse(), cities: [...input.cities].reverse(), maxChargeUsd: 0 })).toMatchObject({ runId: first.runId, cached: true });
    expect((await runsOf(org.a)).length).toBe(1);
    expect(log).toHaveLength(1);
    expect((await get(org.manager, id, input)).quote).toMatchObject({ cached: true, chargedUsd: 0 });
    await db.update(seoRuns).set({ createdAt: daysAgo(8) }).where(eq(seoRuns.id, first.runId));
    const again = await kit.run<Started>(org.manager, "seo.planner.run", { ...input, maxChargeUsd: 5 });
    expect(again.cached).toBe(false);
    expect(again.runId).not.toBe(first.runId);
  });

  it("fix 3. two spellings of one key in the other order are the same request: same cache key, a hit, no new task or debit", async () => {
    const org = await kit.makeOrg();
    const id = await seed(org);
    const base = { locationId: id, countryIso: "US", cities: [CITIES[0]] };
    const first = await kit.run<Started>(org.manager, "seo.planner.run", { ...base, services: ["St. Louis plumber", "St Louis plumber"], maxChargeUsd: 5 });
    const { t, log } = counting();
    await runSeoJob(db, first.runId, { transport: t });
    const again = await kit.run<Started>(org.manager, "seo.planner.run", { ...base, services: ["St Louis plumber", "St. Louis plumber"], maxChargeUsd: 0 });
    expect(again).toMatchObject({ runId: first.runId, cached: true, chargedUsd: 0 });
    expect(log).toHaveLength(1);
    expect((await runsOf(org.a)).length).toBe(1);
    expect((await get(org.manager, id, { services: ["St Louis plumber", "St. Louis plumber"], cities: [CITIES[0]] })).quote).toMatchObject({ cached: true, chargedUsd: 0 });
  });

  it("4. a different selection, or the same one for another location, is not a cache hit", async () => {
    const org = await kit.makeOrg();
    const id = await seed(org);
    const other = await seed(org);
    const input = { locationId: id, countryIso: "US", services: SERVICES.slice(0, 3), cities: CITIES.slice(0, 2), maxChargeUsd: 5 };
    const first = await kit.run<Started>(org.manager, "seo.planner.run", input);
    await runSeoJob(db, first.runId);
    expect((await kit.run<Started>(org.manager, "seo.planner.run", { ...input, services: SERVICES.slice(0, 4) })).cached).toBe(false);
    expect((await kit.run<Started>(org.manager, "seo.planner.run", { ...input, cities: CITIES.slice(0, 1) })).cached).toBe(false);
    expect((await kit.run<Started>(org.manager, "seo.planner.run", { ...input, locationId: other })).cached).toBe(false);
  });

  it("5. a no_data run is a hit for 7 days; a failed run never is; get keeps the last result while a new run is working", async () => {
    const org = await kit.makeOrg();
    const id = await seed(org);
    const input = { locationId: id, countryIso: "US", services: SERVICES.slice(0, 2), cities: CITIES.slice(0, 2), maxChargeUsd: 5 };
    const first = await kit.run<Started>(org.manager, "seo.planner.run", input);
    await runSeoJob(db, first.runId);
    await db.update(seoRuns).set({ note: "no_data" }).where(eq(seoRuns.id, first.runId));
    expect(await kit.run<Started>(org.manager, "seo.planner.run", { ...input, maxChargeUsd: 0 })).toMatchObject({ runId: first.runId, cached: true });
    await db.update(seoRuns).set({ status: "failed", error: "x", note: null }).where(eq(seoRuns.id, first.runId));
    const second = await kit.run<Started>(org.manager, "seo.planner.run", input);
    expect(second.cached).toBe(false);
    const g = await get(org.manager, id);
    expect(g.pending).toMatchObject({ runId: second.runId });
    expect(g.latest).toBeNull();
    await runSeoJob(db, second.runId);
    const third = await kit.run<Started>(org.manager, "seo.planner.run", { ...input, services: SERVICES.slice(0, 3) });
    const g2 = await get(org.manager, id);
    expect(g2.pending).toMatchObject({ runId: third.runId });
    expect(g2.latest!.runId).toBe(second.runId);
    expect(g2.history.length).toBe(3);
  });

  it("6. refusals leave no run; 20 x 10 is accepted; maxChargeUsd below a live price is refused; own key passes with 0", async () => {
    const org = await kit.makeOrg();
    const id = await seed(org);
    const base = { locationId: id, countryIso: "US", maxChargeUsd: 5 };
    const many = Array.from({ length: 21 }, (_, i) => `service ${i}`);
    expect(await codeOf(kit.run(org.manager, "seo.planner.run", { ...base, services: many, cities: CITIES.slice(0, 1) }))).toBe("INVALID_INPUT");
    expect(await codeOf(kit.run(org.manager, "seo.planner.run", { ...base, services: ["crown"], cities: Array.from({ length: 11 }, (_, i) => `City${i},Texas,United States`) }))).toBe("INVALID_INPUT");
    expect(await codeOf(kit.run(org.manager, "seo.planner.run", { ...base, services: ["crown"], cities: ["Atlantis,Texas,United States"] }))).toBe("INVALID_INPUT");
    expect(await codeOf(kit.run(org.manager, "seo.planner.run", { ...base, services: ["Teeth (laser)"], cities: CITIES.slice(0, 1) }))).toBe("INVALID_INPUT");
    expect(await runsOf(org.a)).toHaveLength(0);
    // 20 x 10 needs 10 cities: the sample list has 5, so five more go into the stored list for this test.
    const extra = Array.from({ length: 5 }, (_, i) => ({ countryIso: "US", locationCode: 9300100 + i, locationName: `Testville${String.fromCharCode(97 + i)},Texas,United States`, locationType: "City", fetchedAt: new Date() }));
    await db.insert(dfsGeoLocations).values(extra).onConflictDoNothing();
    const ok = await kit.run<Started>(org.manager, "seo.planner.run", { ...base, services: Array.from({ length: 20 }, (_, i) => `service ${String.fromCharCode(97 + i)}`), cities: [...CITIES, ...extra.map((e) => e.locationName)] });
    expect(ok.status).toBe("queued");
    expect((await db.select().from(seoRuns).where(eq(seoRuns.id, ok.runId)))[0]!.result).toMatchObject({ cells: expect.any(Array) });
    await db.delete(dfsGeoLocations).where(inArray(dfsGeoLocations.locationCode, extra.map((e) => e.locationCode)));

    vi.stubEnv("DATAFORSEO_LOGIN", "login");
    vi.stubEnv("DATAFORSEO_PASSWORD", "password");
    vi.stubEnv("DFS_PLATFORM_DAILY_CAP_USD", "1000000000");
    // No real request may ever be made: a stale city list would otherwise ask DataForSEO for it.
    vi.stubGlobal("fetch", async () => {
      throw new Error("no real request may be made");
    });
    try {
      const live = await kit.makeOrg();
      const lid = await seed(live);
      const input = { services: ["crown"], cities: [CITIES[0]!] };
      // Live: the city must be in the stored list.
      await db.insert(dfsGeoLocations).values({ countryIso: "US", locationCode: 9300001, locationName: CITIES[0]!, locationType: "City", fetchedAt: new Date() }).onConflictDoNothing();
      const q = (await get(live.manager, lid, input)).quote!;
      expect(q).toMatchObject({ source: "live", chargedUsd: 0.12 });
      const low = await kit.run(live.manager, "seo.planner.run", { ...input, locationId: lid, countryIso: "US", maxChargeUsd: q.chargedUsd - 0.01 }).catch((e: Error) => e.message);
      expect(low).toMatch(/The price is now \$0\.12/);
      expect(await runsOf(live.a)).toHaveLength(0);
      const own = await kit.makeOrg();
      await kit.run(own.owner, "geogrid.byoKey.set", { login: `own-${Math.random().toString(36).slice(2, 8)}@example.com`, password: "pw-SECRET-1234" });
      const oid = await seed(own);
      expect((await get(own.manager, oid, input)).quote).toMatchObject({ byo: true, chargedUsd: 0 });
      const r = await kit.run<Started>(own.manager, "seo.planner.run", { ...input, locationId: oid, countryIso: "US", maxChargeUsd: 0 });
      const [run] = await db.select().from(seoRuns).where(eq(seoRuns.id, r.runId));
      expect(run).toMatchObject({ byo: true, dataSource: "live", spendId: null });
      expect(Number(run!.estimateChargeUsd)).toBe(0);
      await db.delete(dfsGeoLocations).where(eq(dfsGeoLocations.locationCode, 9300001));
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("6b. pending and failed come from the current data source only; history keeps every source", async () => {
    const org = await kit.makeOrg();
    const id = await seed(org);
    const base = { orgId: org.orgId, workspaceId: org.a, locationId: id, kind: "planner" as const, countryIso: "US", languageCode: "en", dataSource: "live" as const, estimateChargeUsd: "0.1200", providerEstimateUsd: "0.090000", result: {} };
    await db.insert(seoRuns).values([
      { ...base, cacheKey: "planner|other-1", status: "failed", error: "x" },
      { ...base, cacheKey: "planner|other-2", status: "queued" },
    ]);
    const g = await get(org.manager, id);
    expect(g.pending).toBeNull();
    expect(g.failed).toBeNull();
    expect(g.history).toHaveLength(2);
  });

  it("7. a client viewer reads results with no money and cannot run; a manager sees numbers", async () => {
    const org = await kit.makeOrg();
    const id = await seed(org);
    const q = (await get(org.manager, id)).quote!;
    const r = await kit.run<Started>(org.manager, "seo.planner.run", { locationId: id, countryIso: "US", services: ["crown"], cities: [CITIES[0]], maxChargeUsd: q.chargedUsd });
    await runSeoJob(db, r.runId);
    const v = await get(org.viewerA, id);
    expect(v.latest!.status).toBe("done");
    expect(v.latest!.cells.length).toBeGreaterThan(0);
    expect(v.quote).toBeNull();
    expect(v.latest!.chargedUsd).toBeNull();
    for (const h of v.history) expect(h.chargedUsd).toBeNull();
    expect(JSON.stringify(v)).not.toMatch(/chargedUsd":\d/);
    expect(await codeOf(kit.run(org.viewerA, "seo.planner.run", { locationId: id, countryIso: "US", services: ["crown"], cities: [CITIES[0]], maxChargeUsd: 5 }))).toBe("FORBIDDEN");
    const m = await get(org.manager, id);
    expect(typeof m.quote!.chargedUsd).toBe("number");
    expect(typeof m.latest!.chargedUsd).toBe("number");
    for (const h of m.history) expect(typeof h.chargedUsd).toBe("number");
  });

  it("S2. one profile service outside 2 to 80 characters is not offered, and the rest of the default selection stays", async () => {
    const org = await kit.makeOrg();
    const id = await seed(org, { services: [...SERVICES.slice(0, 9), "x".repeat(95)] });
    const g = await get(org.manager, id);
    expect([...g.seeds.services].sort()).toEqual(SERVICES.slice(0, 9).sort());
    expect(g.selection!.services).toHaveLength(10);
    expect(g.selection!.services.some((x) => x.length > 80)).toBe(false);
    expect(g.selection!.cities).toHaveLength(5); // the five matched service areas of seed()
  });

  it("N3. a stored run reopened for a request with services whose cells were never sent shows them as Not checked", async () => {
    const org = await kit.makeOrg();
    const id = await seed(org);
    const first = await kit.run<Started>(org.manager, "seo.planner.run", { locationId: id, countryIso: "US", services: ["Crown"], cities: [CITIES[0]], maxChargeUsd: 5 });
    await runSeoJob(db, first.runId);
    const again = await kit.run<Started>(org.manager, "seo.planner.run", { locationId: id, countryIso: "US", services: ["Crown", "Bridge (x)"], cities: [CITIES[0]], maxChargeUsd: 0 });
    expect(again).toMatchObject({ runId: first.runId, cached: true });
    const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.orgId, org.orgId), eq(auditLog.action, "seo.planner.reopened")));
    expect((audit!.after as { resultUpdated?: boolean }).resultUpdated).toBe(true);
    const g = await get(org.manager, id);
    expect(g.latest!.services).toEqual(["Crown", "Bridge (x)"]);
    expect(g.latest!.cells.map((c) => [c.service, c.sent, typeof c.volume])).toEqual([["Crown", true, "number"], ["Bridge (x)", false, "object"]]);
  });

  it("8. another organization's location is NOT_FOUND for get and run", async () => {
    const org = await kit.makeOrg();
    const other = await kit.makeOrg();
    const id = await seed(org);
    expect(await codeOf(get(other.manager, id))).toBe("NOT_FOUND");
    expect(await codeOf(kit.run(other.manager, "seo.planner.run", { locationId: id, countryIso: "US", services: ["crown"], cities: [CITIES[0]], maxChargeUsd: 5 }))).toBe("NOT_FOUND");
  });

  it("9. over MCP the run is a proposal whose preview names the location, the matrix and the price; nothing is queued", async () => {
    const org = await kit.makeOrg();
    const id = await seed(org);
    const agent = await mcpAgent(org);
    const out = (await executeToolCall(db, agent, "seo.planner.run", { locationId: id, countryIso: "US", services: SERVICES, cities: CITIES.slice(0, 5), maxChargeUsd: 5 })) as { preview?: { summary: string } };
    expect(out.preview?.summary).toContain("Riverside Plumbing");
    expect(out.preview?.summary).toContain("10 services x 5 cities");
    expect(out.preview?.summary).toMatch(/\$\d+\.\d\d|free/);
    expect(await runsOf(org.a)).toHaveLength(0);
  });
});
