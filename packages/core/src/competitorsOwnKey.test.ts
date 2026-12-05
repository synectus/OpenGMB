import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { competitorProfileTasks, createDb, gridConfigs, gridRuns, gridTasks, locations, platformDfsSpend } from "@opengmb/db";
import { LOCATION_CENTER } from "./config/location-center";
import { collectCompetitorProfiles, refreshCompetitorProfiles } from "./competitors/refresh";
import { createDriverRegistry } from "./geogrid/drivers";
import { GRID_COLLECT_QUEUE, GRID_RUN_QUEUE, markReceivedAndCollect, processGridCollect, processGridRun, requestGridRuns } from "./geogrid/run";
import { setSharedMockGoogleClient } from "./google/factory";
import { MockGoogleClient } from "./google/mock-client";
import { LOCATION_CENTER_QUEUE, liveDfsCenter, processLocationCenter } from "./locations/center";
import { makeKit } from "./testkit";

// Competitor profile refresh and the location-centre lookup use an organization's own DataForSEO key, even on a server
// with none in its environment. DataForSEO is never called: global fetch is a stub that answers by path.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
const mock = new MockGoogleClient();
const kit = makeKit(db, mock);
const boss = new PgBoss(url);
const reg = createDriverRegistry();
const uniq = () => Math.random().toString(36).slice(2, 10);

const saved = { login: process.env.DATAFORSEO_LOGIN, password: process.env.DATAFORSEO_PASSWORD, base: process.env.DATAFORSEO_API_BASE };
const restore = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));

/** Every request the stub saw: the path and the login that signed it (never the password). */
let calls: { path: string; login: string }[] = [];
beforeEach(() => {
  delete process.env.DATAFORSEO_LOGIN;
  delete process.env.DATAFORSEO_PASSWORD;
  delete process.env.DATAFORSEO_API_BASE;
  // Platform-key cases draw on the shared platform daily cap; this file does not test the cap, and in a parallel full
  // run other files leave large fill rows for today. The afterEach below restores it.
  vi.stubEnv("DFS_PLATFORM_DAILY_CAP_USD", "1000000000");
  calls = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (!u.hostname.endsWith("dataforseo.com")) throw new Error(`unexpected request to ${u.hostname}`);
    const auth = String((init?.headers as Record<string, string>).authorization).replace("Basic ", "");
    calls.push({ path: u.pathname, login: Buffer.from(auth, "base64").toString().split(":")[0]! });
    if (init?.method === "GET") return new Response(JSON.stringify({ status_code: 20000, tasks: [{ status_code: 40602, status_message: "Task In Queue" }] }));
    const body = JSON.parse(String(init!.body)) as { data?: unknown; tag?: string }[];
    if (u.pathname === LOCATION_CENTER.dataforseo.path) {
      return new Response(JSON.stringify({ status_code: 20000, tasks: [{ status_code: 20000, cost: 0.0054, result: [{ items: [{ latitude: 29.5, longitude: -98.5 }] }] }] }));
    }
    return new Response(JSON.stringify({ status_code: 20000, tasks: body.map((b) => ({ id: `ref-${uniq()}`, status_code: 20100, cost: 0.002, data: { tag: b.tag } })) }));
  });
});
afterEach(() => {
  restore("DATAFORSEO_LOGIN", saved.login);
  restore("DATAFORSEO_PASSWORD", saved.password);
  restore("DATAFORSEO_API_BASE", saved.base);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
beforeAll(async () => {
  setSharedMockGoogleClient(mock);
  await boss.start();
  await boss.createQueue(GRID_RUN_QUEUE);
  await boss.createQueue(GRID_COLLECT_QUEUE);
  await boss.createQueue(LOCATION_CENTER_QUEUE);
});
afterAll(async () => {
  await boss.stop();
  setSharedMockGoogleClient(null);
  await kit.deactivateAll();
  await sql.end();
});

/** A tracker whose stored scan counts as a live one (the sample scan is relabelled), for an org that may hold its own key. */
async function liveTracker(login?: string) {
  const org = await kit.makeOrg();
  const loc = await org.mkLoc(org.a);
  if (login) await kit.run(org.owner, "geogrid.byoKey.set", { login, password: `pw-${uniq()}-SECRET` });
  const created = await kit.run<{ config: { id: string } }>(org.manager, "geogrid.configs.create", {
    locationId: loc.row.id, keywords: ["emergency dentist"], gridSize: 3, radiusM: 3000, centerLat: 29.4241, centerLng: -98.4936, competitorRefresh: "weekly",
  });
  const [config] = await db.select().from(gridConfigs).where(eq(gridConfigs.id, created.config.id));
  const runs = await db.transaction((tx) => requestGridRuns(tx, { config: config!, requestedBy: null, audit: async () => {}, drivers: reg }));
  for (const r of runs) {
    await processGridRun(db, r.runId, { drivers: reg, pingbackBaseUrl: "https://worker.test" });
    for (const t of await db.select().from(gridTasks).where(eq(gridTasks.runId, r.runId))) {
      await db.transaction((tx) => markReceivedAndCollect(tx, t.id));
      await processGridCollect(db, t.id, { drivers: reg });
    }
  }
  await db.update(gridRuns).set({ dataSource: "live" }).where(eq(gridRuns.configId, created.config.id));
  return { org, configId: created.config.id, locationId: loc.row.id };
}
const tasksOf = (orgId: string) => db.select().from(competitorProfileTasks).where(eq(competitorProfileTasks.orgId, orgId));
const signedBy = (login: string) => calls.filter((c) => c.login === login).length;

describe("competitor profile refresh with the organization's own DataForSEO key", () => {
  it("1. server with no keys: the refresh runs live with the org's key, records no charge, and spends none of the platform's cap", async () => {
    const login = `a-${uniq()}@example.com`;
    const t = await liveTracker(login);
    const out = await refreshCompetitorProfiles(db, t.configId);
    expect(out).toMatchObject({ outcome: "submitted", chargedUsd: 0 });
    const tasks = await tasksOf(t.org.orgId);
    expect(tasks.length).toBeGreaterThan(0);
    expect(tasks.every((x) => x.dataSource === "live" && x.byo && Number(x.chargedUsd) === 0 && Number(x.providerCostUsd) > 0)).toBe(true);
    expect(calls.length).toBeGreaterThan(0);
    expect(signedBy(login)).toBe(calls.length);
  });

  it("2. the answers are collected with the same org's key, and a key deleted meanwhile never falls back to the platform's", async () => {
    const login = `a-${uniq()}@example.com`;
    const t = await liveTracker(login);
    await refreshCompetitorProfiles(db, t.configId);
    calls = [];
    const first = await collectCompetitorProfiles(db, { orgIds: [t.org.orgId] });
    expect(first.pending).toBeGreaterThan(0);
    expect(calls.length).toBeGreaterThan(0);
    expect(signedBy(login)).toBe(calls.length);
    await kit.run(t.org.owner, "geogrid.byoKey.delete", {});
    vi.stubEnv("DATAFORSEO_LOGIN", `platform-${uniq()}`);
    vi.stubEnv("DATAFORSEO_PASSWORD", `pw-${uniq()}`);
    calls = [];
    const second = await collectCompetitorProfiles(db, { orgIds: [t.org.orgId] });
    expect(second.pending).toBe(first.pending);
    expect(calls).toHaveLength(0);
  });

  it("3. a key deleted before the refresh makes the org a platform customer again, priced and reserved as before", async () => {
    const t = await liveTracker(`a-${uniq()}@example.com`);
    // The org key decides the source when the refresh starts; take it away after the tracker's scan, then give the server a key.
    await kit.run(t.org.owner, "geogrid.byoKey.delete", {});
    vi.stubEnv("DATAFORSEO_LOGIN", `platform-${uniq()}`);
    vi.stubEnv("DATAFORSEO_PASSWORD", `pw-${uniq()}`);
    // Without its own key the org is a normal platform customer again: priced, reserved on the platform's ledger.
    const out = await refreshCompetitorProfiles(db, t.configId);
    expect(out.outcome).toBe("submitted");
    expect((await tasksOf(t.org.orgId)).every((x) => !x.byo && Number(x.chargedUsd) > 0)).toBe(true);
  });

  it("4. server WITH keys, org with its own key: the org key is used and nothing is charged or spent on the platform", async () => {
    vi.stubEnv("DATAFORSEO_LOGIN", `platform-${uniq()}`);
    vi.stubEnv("DATAFORSEO_PASSWORD", `pw-${uniq()}`);
    const login = `a-${uniq()}@example.com`;
    const t = await liveTracker(login);
    expect(await refreshCompetitorProfiles(db, t.configId)).toMatchObject({ outcome: "submitted", chargedUsd: 0 });
    expect(calls.length).toBeGreaterThan(0);
    expect(signedBy(login)).toBe(calls.length);
    expect((await tasksOf(t.org.orgId)).every((x) => x.byo && Number(x.chargedUsd) === 0)).toBe(true);
  });

  it("5. server WITH keys, org without its own key: unchanged, the platform key is used and priced", async () => {
    const platform = `platform-${uniq()}`;
    vi.stubEnv("DATAFORSEO_LOGIN", platform);
    vi.stubEnv("DATAFORSEO_PASSWORD", `pw-${uniq()}`);
    const t = await liveTracker();
    const out = await refreshCompetitorProfiles(db, t.configId);
    expect(out.outcome).toBe("submitted");
    expect(signedBy(platform)).toBe(calls.length);
    expect(calls.length).toBeGreaterThan(0);
    expect((await tasksOf(t.org.orgId)).every((x) => !x.byo && Number(x.chargedUsd) > 0 && Number(x.providerCostUsd) > 0)).toBe(true);
  });

  it("6. no key anywhere: it stays as today (no live scan to profile, nothing sent)", async () => {
    const t = await liveTracker();
    expect(await refreshCompetitorProfiles(db, t.configId)).toEqual({ outcome: "no_scan_data" });
    expect(calls).toHaveLength(0);
  });

  it("7. one org's key is never used for another org", async () => {
    const loginA = `a-${uniq()}@example.com`;
    const loginB = `b-${uniq()}@example.com`;
    const a = await liveTracker(loginA);
    const b = await liveTracker(loginB);
    await refreshCompetitorProfiles(db, b.configId);
    expect(calls.length).toBeGreaterThan(0);
    expect(signedBy(loginB)).toBe(calls.length);
    expect(signedBy(loginA)).toBe(0);
    calls = [];
    await collectCompetitorProfiles(db, { orgIds: [a.org.orgId, b.org.orgId] });
    expect(signedBy(loginB)).toBe(calls.length);
    expect(signedBy(loginA)).toBe(0);
  });
});

describe("refresh price shown to an organization with its own key", () => {
  it("11. no OpenGMB markup and a flag for the UI; unchanged for an org without a key", async () => {
    const own = await liveTracker(`a-${uniq()}@example.com`);
    const plain = await liveTracker();
    type Cfg = { configs: { id: string; competitorRefreshEstimateUsd: number | null; competitorRefreshOwnKey: boolean }[] };
    const list = async (o: typeof own) => (await kit.run<Cfg>(o.org.manager, "geogrid.configs.list", {})).configs.find((c) => c.id === o.configId)!;
    const a = await list(own);
    const b = await list(plain);
    expect(a.competitorRefreshOwnKey).toBe(true);
    expect(b.competitorRefreshOwnKey).toBe(false);
    expect(b.competitorRefreshEstimateUsd).toBeGreaterThan(a.competitorRefreshEstimateUsd!);
    type Prof = { refresh: { estimatedRefreshUsd: number | null; estimatedRefreshOwnKey: boolean } };
    expect((await kit.run<Prof>(own.org.manager, "geogrid.competitors.profiles", { configId: own.configId })).refresh).toMatchObject({ estimatedRefreshOwnKey: true });
    expect((await kit.run<Prof>(plain.org.manager, "geogrid.competitors.profiles", { configId: plain.configId })).refresh).toMatchObject({ estimatedRefreshOwnKey: false });
    type Set = { weeklyRefreshEstimateUsd: number; weeklyRefreshOwnKey: boolean };
    const sa = await kit.run<Set>(own.org.manager, "geogrid.settings.get", {});
    const sb = await kit.run<Set>(plain.org.manager, "geogrid.settings.get", {});
    expect(sa.weeklyRefreshOwnKey).toBe(true);
    expect(sb.weeklyRefreshOwnKey).toBe(false);
    expect(sa.weeklyRefreshEstimateUsd).toBe(a.competitorRefreshEstimateUsd);
  });
});

describe("location centre lookup with the organization's own DataForSEO key", () => {
  const ADDR = { regionCode: "US", locality: "San Antonio", addressLines: ["1 Main St"] };
  async function centreSetup(login?: string) {
    const org = await kit.makeOrg();
    const loc = await org.mkLoc(org.a);
    if (login) await kit.run(org.owner, "geogrid.byoKey.set", { login, password: `pw-${uniq()}-SECRET` });
    const g = (mock as unknown as { locations: { name: string; metadata?: unknown; storefrontAddress?: unknown }[] }).locations.find((l) => l.name === loc.google)!;
    g.storefrontAddress = ADDR;
    g.metadata = { placeId: "ChIJ-center-test-place" };
    return { org, loc };
  }
  const job = (loc: { row: { id: string } }) => ({ locationId: loc.row.id, reason: "onboarding" as const });
  const noPlaces = async () => null;

  const spendFor = (locationId: string) => db.select().from(platformDfsSpend).where(eq(platformDfsSpend.locationId, locationId)).then((r) => r.length);

  it("8. server with no live platform key: the lookup uses the org's key and leaves no platform spend row for the location", async () => {
    const login = `a-${uniq()}@example.com`;
    const { loc } = await centreSetup(login);
    const r = await processLocationCenter(db, job(loc), { client: mock, places: noPlaces });
    expect(r).toMatchObject({ outcome: "resolved", source: "dataforseo" });
    expect(calls.length).toBe(1);
    expect(signedBy(login)).toBe(1);
    expect(await spendFor(loc.row.id)).toBe(0);
    const [l] = await db.select().from(locations).where(and(eq(locations.id, loc.row.id)));
    expect(l!.centerSource).toBe("dataforseo");
  });

  it("8b. server WITH a live platform key: the platform key pays for the lookup, as before, even when the org has its own", async () => {
    const platform = `platform-${uniq()}`;
    vi.stubEnv("DATAFORSEO_LOGIN", platform);
    vi.stubEnv("DATAFORSEO_PASSWORD", `pw-${uniq()}`);
    const login = `a-${uniq()}@example.com`;
    const { loc } = await centreSetup(login);
    const r = await processLocationCenter(db, job(loc), { client: mock, places: noPlaces });
    expect(r).toMatchObject({ outcome: "resolved", source: "dataforseo" });
    expect(signedBy(platform)).toBe(1);
    expect(signedBy(login)).toBe(0);
    expect(await spendFor(loc.row.id)).toBe(1);
  });

  it("9. an org without a key on a server with none makes no DataForSEO call, as today", async () => {
    const { loc } = await centreSetup();
    const r = await processLocationCenter(db, job(loc), { client: mock, places: noPlaces });
    expect(calls).toHaveLength(0);
    expect(r.outcome).not.toBe("resolved");
  });

  it("10. the key is gone when the lookup runs: nothing goes out, not even on the platform's key", async () => {
    const lookup = liveDfsCenter({ credentials: async () => null });
    vi.stubEnv("DATAFORSEO_LOGIN", `platform-${uniq()}`);
    vi.stubEnv("DATAFORSEO_PASSWORD", `pw-${uniq()}`);
    expect(await lookup("ChIJ-x", 2840)).toBeNull();
    expect(calls).toHaveLength(0);
  });
});
