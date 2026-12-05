import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, platformDfsSpend, seoDomainSnapshots, seoKeywordLists, seoRuns, seoSavedKeywords, seoSiteCompetitors, seoSites } from "@opengmb/db";
import { SEO_PLANNER, SEO_RUNS } from "../../config/seo";
import { DfsRetryableError } from "../../geogrid/drivers/errors";
import { parseSerpTaskGet } from "../../geogrid/drivers/dataforseo";
import type { DfsTaskGetResponse } from "../../geogrid/drivers/fixtures";
import { MockGoogleClient } from "../../google/mock-client";
import { bumpCounter, readCounter } from "../../limits/counters";
import { makeKit } from "../../testkit";
import { plannerSelection, type PlannerResult } from "../planner/cells";
import { ADS_COUNTER_KIND } from "../keywords/run";
import { fixtureKeywordTransport, liveKeywordTransport, type SeoRunTransport } from "../keywords/transport";
import { runSeoJob, sweepStaleSeoRuns } from "./run";
import { runGapCalls, runSuggestCall } from "../competitors/run-competitors";

vi.setConfig({ testTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
const kit = makeKit(db, new MockGoogleClient());
afterAll(async () => { await kit.deactivateAll(); await sql.end(); });
afterEach(() => vi.unstubAllGlobals());

const CITY = "Austin,Texas,United States";
let minute = 0;
/** A distinct, far-future minute per test so the platform-wide Ads counter never leaks between tests. */
const freshNow = () => new Date(Date.UTC(2032, 0, 1, 0, minute++, 5));
const reload = async (id: string) => (await db.select().from(seoRuns).where(eq(seoRuns.id, id)))[0]!;

async function mkSerp(p: { dataSource?: "fixture" | "live"; byo?: boolean; withSpend?: boolean; estimate?: string }) {
  const org = await kit.makeOrg();
  let spendId: string | null = null;
  if (p.withSpend) spendId = (await db.insert(platformDfsSpend).values({ kind: "seo_serp", costUsd: "0.0020" }).returning({ id: platformDfsSpend.id }))[0]!.id;
  const [run] = await db.insert(seoRuns).values({
    orgId: org.orgId, workspaceId: org.a, kind: "serp", keyword: "plumber", countryIso: "US", languageCode: "en",
    targetName: "Acme Plumbing", targetDomain: "acmeplumbing.example",
    cacheKey: `k-${Math.random()}`, dataSource: p.dataSource ?? "fixture", byo: p.byo ?? false, status: "queued",
    estimateChargeUsd: p.estimate ?? "0.0100", providerEstimateUsd: "0.002000", spendId,
  }).returning();
  return { org, run: run! };
}

/** A SERP run requested for a location (its place is fixed on the row, as the action does). */
async function mkSerpAt(centre: { lat: number | null; lng: number | null }) {
  const org = await kit.makeOrg();
  const loc = await org.mkLoc(org.a, { title: "Acme Plumbing", centerLat: centre.lat, centerLng: centre.lng });
  const [run] = await db.insert(seoRuns).values({
    orgId: org.orgId, workspaceId: org.a, locationId: loc.row.id, kind: "serp", keyword: "plumber", countryIso: "US", languageCode: "en",
    targetName: "Acme Plumbing", cacheKey: `k-${Math.random()}`, dataSource: "fixture", status: "queued", estimateChargeUsd: "0.0100", providerEstimateUsd: "0.002000",
    result: { searched: { kind: "location", locationName: "Acme Plumbing", countryIso: null } },
  }).returning();
  return { org, loc, run: run! };
}

async function mkList(p: { dataSource?: "fixture" | "live"; city?: string | null; withSpend?: boolean; keywords?: string[]; estimate?: string }) {
  const org = await kit.makeOrg();
  const keywords = p.keywords ?? ["plumber", "drain cleaning", "water heater repair"];
  const [list] = await db.insert(seoKeywordLists).values({ orgId: org.orgId, workspaceId: org.a, name: `L-${Math.random()}`, countryIso: "US", cityLocationName: p.city === undefined ? CITY : p.city, languageCode: "en" }).returning();
  await db.insert(seoSavedKeywords).values(keywords.map((keyword) => ({ orgId: org.orgId, workspaceId: org.a, listId: list!.id, keyword })));
  let spendId: string | null = null;
  if (p.withSpend) spendId = (await db.insert(platformDfsSpend).values({ kind: "seo_list_metrics", costUsd: "0.1000" }).returning({ id: platformDfsSpend.id }))[0]!.id;
  const [run] = await db.insert(seoRuns).values({
    orgId: org.orgId, workspaceId: org.a, listId: list!.id, kind: "list_metrics", countryIso: "US", cityLocationName: list!.cityLocationName, languageCode: "en",
    cacheKey: `k-${Math.random()}`, dataSource: p.dataSource ?? "fixture", byo: false, status: "queued",
    estimateChargeUsd: p.estimate ?? "0.1500", providerEstimateUsd: "0.1000", spendId, result: { requested: keywords },
  }).returning();
  return { org, list: list!, run: run! };
}
/** A domain run (SEO5) for a saved site. */
async function mkDomain(p: { dataSource?: "fixture" | "live"; byo?: boolean; withSpend?: boolean; estimate?: string } = {}) {
  const org = await kit.makeOrg();
  const [site] = await db.insert(seoSites).values({ orgId: org.orgId, workspaceId: org.a, domain: "riverside.harbourlight.example", countryIso: "US", languageCode: "en" }).returning();
  let spendId: string | null = null;
  if (p.withSpend) spendId = (await db.insert(platformDfsSpend).values({ kind: "seo_domain", costUsd: "0.0541" }).returning({ id: platformDfsSpend.id }))[0]!.id;
  const [run] = await db.insert(seoRuns).values({
    orgId: org.orgId, workspaceId: org.a, siteId: site!.id, kind: "domain", targetDomain: site!.domain, countryIso: "US", languageCode: "en",
    cacheKey: `domain|${Math.random()}`, dataSource: p.dataSource ?? "fixture", byo: p.byo ?? false, status: "queued",
    estimateChargeUsd: p.estimate ?? "0.0700", providerEstimateUsd: "0.054120", spendId,
  }).returning();
  return { org, site: site!, run: run! };
}
const snapsOf = (runId: string) => db.select().from(seoDomainSnapshots).where(eq(seoDomainSnapshots.runId, runId));
type Kind = "overview" | "ranked_keywords" | "relevant_pages";
/** Fixture answers with a cost per call; `fail` kinds throw, `empty` kinds answer with nothing. */
function domainT(p: { cost?: number; fail?: Kind[]; empty?: Kind[] } = {}): SeoRunTransport {
  const fx = fixtureKeywordTransport();
  return {
    ...fx,
    fixture: false,
    labsDomain: async (kind, q) => {
      if (p.fail?.includes(kind)) throw new DfsRetryableError(50000, "down");
      if (p.empty?.includes(kind)) return { result: { total_count: 0, items: [] }, costUsd: p.cost ?? 0 };
      return { ...(await fx.labsDomain(kind, q)), costUsd: p.cost ?? 0 };
    },
  };
}
const savedOf = (listId: string) => db.select().from(seoSavedKeywords).where(eq(seoSavedKeywords.listId, listId));

/** Fixture answers, with the cost DataForSEO would report per call; Google Ads has no answer for "water heater repair". */
function costed(c: { labs?: number; ads?: number; serp?: number }, fail: Partial<{ labs: boolean; ads: boolean }> = {}): SeoRunTransport {
  const fx = fixtureKeywordTransport();
  return {
    ...fx,
    fixture: false,
    labsOverview: async (q) => {
      if (fail.labs) throw new DfsRetryableError(50000, "down");
      return { ...(await fx.labsOverview(q)), costUsd: c.labs ?? 0 };
    },
    adsVolume: async (q) => {
      if (fail.ads) throw new DfsRetryableError(50000, "down");
      const r = await fx.adsVolume(q);
      return { items: r.items.filter((i) => i.keyword !== "water heater repair"), costUsd: c.ads ?? 0 };
    },
    serpLive: async (q) => ({ ...(await fx.serpLive(q)), costUsd: c.serp ?? 0 }),
  };
}

describe("SEO2 paid run job", () => {
  it("1. SERP, fixture, with a target: running with started_at, then done; local pack, 10 organic, own positions; charge 0", async () => {
    const { run } = await mkSerp({});
    const now = freshNow();
    expect(await runSeoJob(db, run.id, { now })).toEqual({ outcome: "done" });
    const r = await reload(run.id);
    const result = r.result as { items: { kind: string; rank: number }[]; own: { localPackRank: number | null; organicRank: number | null } };
    expect(r.status).toBe("done");
    expect(r.startedAt).toEqual(now);
    expect(result.items.filter((i) => i.kind === "local_pack")).toHaveLength(3);
    expect(result.items.filter((i) => i.kind === "organic")).toHaveLength(10);
    expect(result.own.localPackRank).not.toBeNull();
    expect(result.own.organicRank).not.toBeNull();
    expect(Number(r.chargedUsd)).toBe(0);
  });

  it("2. SERP with no items: failed no_results, charge 0, the spend row settles to the reported cost", async () => {
    const { run } = await mkSerp({ dataSource: "live", withSpend: true });
    const t: SeoRunTransport = { ...fixtureKeywordTransport(), fixture: false, serpLive: async () => ({ results: [], costUsd: 0.002 }) };
    expect(await runSeoJob(db, run.id, { now: freshNow(), transport: t })).toEqual({ outcome: "failed" });
    const r = await reload(run.id);
    expect(r).toMatchObject({ status: "failed", error: "no_results" });
    expect(Number(r.chargedUsd)).toBe(0);
    const [spend] = await db.select().from(platformDfsSpend).where(eq(platformDfsSpend.id, run.spendId!));
    expect(Number(spend!.costUsd)).toBeCloseTo(0.002, 6);
  });

  it("3. list metrics with a city: metrics and metrics_at updated, local volume from Ads, never the national number for a missing keyword", async () => {
    const { list, run } = await mkList({});
    const now = freshNow();
    expect(await runSeoJob(db, run.id, { now, transport: costed({}) })).toEqual({ outcome: "done" });
    const rows = await savedOf(list.id);
    const by = Object.fromEntries(rows.map((k) => [k.keyword, k]));
    for (const k of rows) expect(k.metricsAt).toEqual(now);
    const m = (k: string) => by[k]!.metrics as { searchVolume: number | null; keywordDifficulty: number | null; localVolume: number | null };
    expect(m("plumber").localVolume).not.toBeNull();
    expect(m("plumber").keywordDifficulty).not.toBeNull();
    expect(m("water heater repair").searchVolume).not.toBeNull();
    expect(m("water heater repair").localVolume).toBeNull();
  });

  it("4. list metrics, Ads fails: done with note local_volume_failed, local numbers null, the Ads cost is not counted", async () => {
    const { list, run } = await mkList({ dataSource: "live", withSpend: true, estimate: "5.0000" });
    const now = freshNow();
    await runSeoJob(db, run.id, { now, clock: () => now, transport: costed({ labs: 0.024, ads: 0.09 }, { ads: true }) });
    const r = await reload(run.id);
    expect(r).toMatchObject({ status: "done", note: "local_volume_failed" });
    expect(Number(r.providerCostUsd)).toBeCloseTo(0.024, 6);
    for (const k of await savedOf(list.id)) expect((k.metrics as { localVolume: number | null }).localVolume).toBeNull();
  });

  it("5. a stale running run is claimed again; a late settle from an older claim changes nothing", async () => {
    const { run } = await mkSerp({});
    const t0 = freshNow();
    await db.update(seoRuns).set({ status: "running", startedAt: new Date(t0.getTime() - SEO_RUNS.staleRunningMs - 1000) }).where(eq(seoRuns.id, run.id));
    const fx = fixtureKeywordTransport();
    // While the job waits on the provider, another worker re-claims the run (a newer started_at).
    const slow: SeoRunTransport = {
      ...fx,
      serpLive: async (q) => {
        await db.update(seoRuns).set({ startedAt: new Date(t0.getTime() + 1000) }).where(eq(seoRuns.id, run.id));
        return fx.serpLive(q);
      },
    };
    expect(await runSeoJob(db, run.id, { now: t0, transport: slow })).toEqual({ outcome: "not_queued" });
    const r = await reload(run.id);
    expect(r.status).toBe("running");
    expect(r.result).toEqual({});
  });

  it("5a. FX3: the production case (every result wrapped, URL breadcrumbs) gives the client position 1 and real websites; one log line, counts only, after the commit", async () => {
    const { run } = await mkSerpAt({ lat: 30.27, lng: -97.74 });
    await db.update(seoRuns).set({ targetDomain: "synectus.example" }).where(eq(seoRuns.id, run.id));
    const item = (rank: number, breadcrumb: string) => ({ type: "organic", rank_group: rank, rank_absolute: rank, title: `R${rank}`, domain: "google.com", url: `https://www.google.com/goto?url=CAES${rank}`, breadcrumb });
    const results = parseSerpTaskGet({ version: "x", status_code: 20000, status_message: "Ok.", tasks_count: 1, tasks: [{ id: "t", status_code: 20000, status_message: "m", cost: 0, result: [{ keyword: "synectus", type: "organic", items_count: 3, items: [item(1, "https://www.synectus.example › about"), item(2, "https://other.example"), item(3, "230+ comments")] }] }] } as unknown as DfsTaskGetResponse);
    const transport: SeoRunTransport = { ...fixtureKeywordTransport(), serpLive: async () => ({ results, costUsd: 0 }) };
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((m: unknown) => void lines.push(String(m)));
    try {
      expect(await runSeoJob(db, run.id, { transport })).toEqual({ outcome: "done" });
    } finally {
      spy.mockRestore();
    }
    const done = await reload(run.id);
    const value = done.result as { items: { kind: string; rank: number; domain: string | null }[]; own: { organicRank: number | null; organicUrl: string | null } };
    expect(value.own).toMatchObject({ organicRank: 1, organicUrl: null });
    expect(value.items.filter((i) => i.kind === "organic").map((i) => i.domain)).toEqual(["synectus.example", "other.example", null]);
    const organic = lines.filter((l) => l.includes("organic_collected"));
    expect(organic).toEqual([`[seo-runs] run ${run.id} organic_collected items=3 wrapped=3 no_domain=1 google_domain=0 goto_asked=3 goto_resolved=0 target_found=true from_web=0`]);
    expect(organic[0]).not.toMatch(/synectus|plumber/);
  });

  it("5c. FX4: all items wrapped (the production shape): resolved ones get real websites and pages, the client behind a text breadcrumb is found; unresolved ones keep FX3's result; a failing converter changes nothing else", async () => {
    const item = (rank: number, breadcrumb: string) => ({ type: "organic", rank_group: rank, rank_absolute: rank, title: `R${rank}`, domain: "google.com", url: `https://www.google.com/goto?url=CAES${rank}`, breadcrumb });
    const results = () => parseSerpTaskGet({ version: "x", status_code: 20000, status_message: "Ok.", tasks_count: 1, tasks: [{ id: "t", status_code: 20000, status_message: "m", cost: 0, result: [{ keyword: "synectus", type: "organic", items_count: 3, items: [item(1, "230+ comments"), item(2, "https://www.other.example › x"), item(3, "2 years ago")] }] }] } as unknown as DfsTaskGetResponse);
    const run = async (gotoConvert: SeoRunTransport["gotoConvert"]) => {
      const { run: r } = await mkSerpAt({ lat: 30.27, lng: -97.74 });
      await db.update(seoRuns).set({ targetDomain: "synectus.example" }).where(eq(seoRuns.id, r.id));
      const transport: SeoRunTransport = { ...fixtureKeywordTransport(), serpLive: async () => ({ results: results(), costUsd: 0 }), gotoConvert };
      const calls: string[][] = [];
      const spy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        expect(await runSeoJob(db, r.id, { transport: { ...transport, gotoConvert: gotoConvert && (async (u) => (calls.push(u), gotoConvert(u))) } })).toEqual({ outcome: "done" });
      } finally {
        spy.mockRestore();
      }
      const done = await reload(r.id);
      return { done, calls, value: done.result as { items: { rank: number; domain: string | null; url: string | null }[]; own: { organicRank: number | null; organicUrl: string | null } } };
    };
    const ok = await run(async (urls) => ({ result: urls.filter((u) => u.endsWith("CAES1") || u.endsWith("CAES2")).map((goto) => ({ goto, url: goto.endsWith("CAES1") ? "https://www.synectus.example/about?srsltid=x" : "https://other.example/real" })) }));
    expect(ok.calls).toHaveLength(1);
    expect(ok.value.own).toMatchObject({ organicRank: 1, organicUrl: "https://www.synectus.example/about" });
    expect(ok.value.items.map((i) => [i.rank, i.domain, i.url])).toEqual([[1, "synectus.example", "https://www.synectus.example/about"], [2, "other.example", "https://other.example/real"], [3, null, null]]);
    expect(JSON.stringify(ok.done.result)).not.toContain("google.com/goto");
    const down = await run(async () => { throw new Error("converter down"); });
    expect(down.calls).toHaveLength(1); // asked once, never retried
    expect(down.value.own).toMatchObject({ organicRank: null, organicUrl: null });
    expect(down.value.items.map((i) => [i.domain, i.url])).toEqual([[null, null], ["other.example", null], [null, null]]);
    expect(down.done.status).toBe("done");
    expect(Number(down.done.chargedUsd)).toBe(Number(ok.done.chargedUsd));
  });

  it("5b. a run requested for a location is searched around its centre and stores the coordinate; with the centre gone it fails at charge 0 and never searches the country", async () => {
    const withCentre = await mkSerpAt({ lat: 30.27, lng: -97.74 });
    const seen: (string | null)[] = [];
    const fx = fixtureKeywordTransport();
    const spy: SeoRunTransport = { ...fx, serpLive: async (q) => (seen.push(q.locationCoordinate), fx.serpLive(q)) };
    expect(await runSeoJob(db, withCentre.run.id, { now: freshNow(), transport: spy })).toEqual({ outcome: "done" });
    const r = await reload(withCentre.run.id);
    expect((r.result as { searched: { kind: string; locationName: string; coordinate: string } }).searched).toMatchObject({ kind: "location", locationName: "Acme Plumbing", coordinate: "30.2700000,-97.7400000,200" });
    expect(seen).toEqual(["30.2700000,-97.7400000,200"]);

    const gone = await mkSerpAt({ lat: 30.27, lng: -97.74 });
    await db.update((await import("@opengmb/db")).locations).set({ centerLat: null, centerLng: null }).where(eq((await import("@opengmb/db")).locations.id, gone.loc.row.id));
    const calls: unknown[] = [];
    const spy2: SeoRunTransport = { ...fx, serpLive: async (q) => (calls.push(q), fx.serpLive(q)) };
    expect(await runSeoJob(db, gone.run.id, { now: freshNow(), transport: spy2 })).toEqual({ outcome: "failed" });
    const f = await reload(gone.run.id);
    expect(f).toMatchObject({ status: "failed", error: "location_centre_missing" });
    expect(Number(f.chargedUsd)).toBe(0);
    expect(calls).toHaveLength(0);
    expect((f.result as { searched: { kind: string } }).searched.kind).toBe("location");
  });

  it("5c. an own-key run whose key was removed fails with byo_key_missing at charge 0 and never uses another key", async () => {
    const { run } = await mkSerp({ dataSource: "live", byo: true });
    vi.stubGlobal("fetch", async () => {
      throw new Error("no request may be made");
    });
    expect(await runSeoJob(db, run.id, { now: freshNow() })).toEqual({ outcome: "failed" });
    const r = await reload(run.id);
    expect(r).toMatchObject({ status: "failed", error: "byo_key_missing" });
    expect(Number(r.chargedUsd)).toBe(0);
  });

  it("6. a done run returns not_queued", async () => {
    const { run } = await mkSerp({});
    await runSeoJob(db, run.id, { now: freshNow() });
    expect(await runSeoJob(db, run.id, { now: freshNow() })).toEqual({ outcome: "not_queued" });
  });

  it("7. BYO: the org's credentials sign the calls, no platform Ads counter is taken, charge 0", async () => {
    const org = await kit.makeOrg();
    const login = `byo-${Math.random().toString(36).slice(2, 8)}@example.com`;
    await kit.run(org.owner, "geogrid.byoKey.set", { login, password: `pw-${Math.random()}-SECRET` });
    const [list] = await db.insert(seoKeywordLists).values({ orgId: org.orgId, workspaceId: org.a, name: "byo", countryIso: "US", cityLocationName: CITY, languageCode: "en" }).returning();
    await db.insert(seoSavedKeywords).values({ orgId: org.orgId, workspaceId: org.a, listId: list!.id, keyword: "plumber" });
    const [run] = await db.insert(seoRuns).values({
      orgId: org.orgId, workspaceId: org.a, listId: list!.id, kind: "list_metrics", countryIso: "US", cityLocationName: CITY, languageCode: "en",
      cacheKey: "k-byo", dataSource: "live", byo: true, status: "queued", estimateChargeUsd: "0", providerEstimateUsd: "0.1000", result: { requested: ["plumber"] },
    }).returning();
    const logins: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      if (!u.hostname.endsWith("dataforseo.com")) throw new Error(`unexpected request to ${u.hostname}`);
      logins.push(Buffer.from(String((init?.headers as Record<string, string>).authorization).replace("Basic ", ""), "base64").toString().split(":")[0]!);
      const body = (JSON.parse(String(init!.body)) as Record<string, unknown>[])[0]!;
      const fx = fixtureKeywordTransport();
      const result = u.pathname.includes("keyword_overview")
        ? [{ items: (await fx.labsOverview({ keywords: body.keywords as string[], locationCode: 1, languageCode: "en" })).items }]
        : (await fx.adsVolume({ keywords: body.keywords as string[], locationName: CITY, languageCode: "en" })).items;
      return new Response(JSON.stringify({ status_code: 20000, tasks: [{ status_code: 20000, cost: 0.2, result }] }));
    });
    const now = freshNow();
    const counter = () => readCounter(db, "platform", ADS_COUNTER_KIND, now.toISOString().slice(0, 16));
    const before = await counter();
    expect(await runSeoJob(db, run!.id, { now, clock: () => now })).toEqual({ outcome: "done" });
    expect(logins).toHaveLength(2);
    expect(new Set(logins)).toEqual(new Set([login]));
    expect(await counter()).toBe(before);
    expect(Number((await reload(run!.id)).chargedUsd)).toBe(0);
  });

  it("8. the sweep fails stale queued and running runs with charge 0 and settles the spend row; a fresh run stays", async () => {
    const a = await mkSerp({ dataSource: "live", withSpend: true });
    const b = await mkSerp({ dataSource: "live", withSpend: true });
    const fresh = await mkSerp({ dataSource: "live", withSpend: true });
    const now = freshNow();
    const old = new Date(now.getTime() - SEO_RUNS.sweepQueuedAfterMs - 60_000);
    await db.update(seoRuns).set({ createdAt: old }).where(eq(seoRuns.id, a.run.id));
    await db.update(seoRuns).set({ status: "running", createdAt: old, startedAt: new Date(now.getTime() - SEO_RUNS.sweepRunningAfterMs - 60_000) }).where(eq(seoRuns.id, b.run.id));
    await db.update(seoRuns).set({ createdAt: now }).where(eq(seoRuns.id, fresh.run.id));
    const out = await sweepStaleSeoRuns(db, { now, orgIds: [a.org.orgId, b.org.orgId, fresh.org.orgId] });
    expect(out.failed).toBe(2);
    for (const x of [a, b]) {
      expect(await reload(x.run.id)).toMatchObject({ status: "failed", error: "stale" });
      const [spend] = await db.select().from(platformDfsSpend).where(eq(platformDfsSpend.id, x.run.spendId!));
      expect(Number(spend!.costUsd)).toBe(0);
    }
    expect((await reload(fresh.run.id)).status).toBe("queued");
  });

  it("9. Ads minute full for a city list on a non-fixture source: deferred, still queued", async () => {
    const { run } = await mkList({ dataSource: "live", withSpend: true });
    const now = freshNow();
    for (let i = 0; i < 10; i++) await bumpCounter(db, "platform", ADS_COUNTER_KIND, now.toISOString().slice(0, 16));
    const enq: number[] = [];
    expect(await runSeoJob(db, run.id, { now, transport: costed({}), enqueue: async (_id, s) => void enq.push(s) })).toEqual({ outcome: "deferred" });
    expect(enq).toEqual([60]);
    expect((await reload(run.id)).status).toBe("queued");
  });

  it("10. domain, fixture: queued, running with started_at, done; three snapshots (1 overview, 100 keywords, 50 pages) with the run's ids; charge 0", async () => {
    const { run, site, org } = await mkDomain();
    const now = freshNow();
    expect(await runSeoJob(db, run.id, { now })).toEqual({ outcome: "done" });
    const r = await reload(run.id);
    expect(r).toMatchObject({ status: "done", note: null });
    expect(r.startedAt).toEqual(now);
    expect(Number(r.chargedUsd)).toBe(0);
    const snaps = await snapsOf(run.id);
    expect(snaps.map((x) => x.kind).sort()).toEqual(["overview", "ranked_keywords", "top_pages"]);
    for (const x of snaps) expect(x).toMatchObject({ orgId: org.orgId, workspaceId: org.a, domain: site.domain });
    const by = Object.fromEntries(snaps.map((x) => [x.kind, x.payload as { items: unknown[]; overview?: { etv: number } }]));
    expect(by.overview!.overview!.etv).toBeGreaterThan(0);
    expect(by.ranked_keywords!.items).toHaveLength(100);
    expect(by.top_pages!.items).toHaveLength(50);
  });

  it("11. domain, ranked_keywords call throws: done with note partial, missing listed, two snapshots, provider cost is the sum of the two", async () => {
    const { run } = await mkDomain({ dataSource: "live", withSpend: true, estimate: "5.0000" });
    expect(await runSeoJob(db, run.id, { now: freshNow(), transport: domainT({ cost: 0.01, fail: ["ranked_keywords"] }) })).toEqual({ outcome: "done" });
    const r = await reload(run.id);
    expect(r).toMatchObject({ status: "done", note: "partial", result: { missing: ["ranked_keywords"] } });
    expect(Number(r.providerCostUsd)).toBeCloseTo(0.02, 6);
    expect((await snapsOf(run.id)).map((x) => x.kind).sort()).toEqual(["overview", "top_pages"]);
  });

  it("12. domain, all three calls throw: failed, charge 0, no snapshots", async () => {
    const { run } = await mkDomain({ dataSource: "live", withSpend: true });
    expect(await runSeoJob(db, run.id, { now: freshNow(), transport: domainT({ fail: ["overview", "ranked_keywords", "relevant_pages"] }) })).toEqual({ outcome: "failed" });
    const r = await reload(run.id);
    expect(r.status).toBe("failed");
    expect(r.error).toBeTruthy();
    expect(Number(r.chargedUsd)).toBe(0);
    expect(await snapsOf(run.id)).toHaveLength(0);
  });

  it("13. domain, no overview item and no ranked keywords: done with note no_data, charged the provider cost with markup (not above the estimate), three snapshots, the overview payload is null", async () => {
    const { run } = await mkDomain({ dataSource: "live", withSpend: true });
    expect(await runSeoJob(db, run.id, { now: freshNow(), transport: domainT({ cost: 0.012, empty: ["overview", "ranked_keywords", "relevant_pages"] }) })).toEqual({ outcome: "done" });
    const r = await reload(run.id);
    expect(r).toMatchObject({ status: "done", note: "no_data" });
    expect(Number(r.chargedUsd)).toBeGreaterThan(0); // an empty answer is charged like any other check: the platform paid the provider
    expect(Number(r.chargedUsd)).toBeLessThanOrEqual(0.07);
    const snaps = await snapsOf(run.id);
    expect(snaps).toHaveLength(3);
    expect((snaps.find((x) => x.kind === "overview")!.payload as { overview: unknown }).overview).toBeNull();
    const [spend] = await db.select().from(platformDfsSpend).where(eq(platformDfsSpend.id, run.spendId!));
    expect(Number(spend!.costUsd)).toBeCloseTo(0.036, 4);
  });

  it("14. domain, BYO: the org's credentials sign all three calls, charge 0; a removed key fails the run as byo_key_missing without calling any key", async () => {
    const { run, org } = await mkDomain({ dataSource: "live", byo: true, estimate: "0" });
    const login = `byo-${Math.random().toString(36).slice(2, 8)}@example.com`;
    await kit.run(org.owner, "geogrid.byoKey.set", { login, password: `pw-${Math.random()}-SECRET` });
    const logins: string[] = [];
    const paths: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      if (!u.hostname.endsWith("dataforseo.com")) throw new Error(`unexpected request to ${u.hostname}`);
      logins.push(Buffer.from(String((init?.headers as Record<string, string>).authorization).replace("Basic ", ""), "base64").toString().split(":")[0]!);
      paths.push(u.pathname);
      const body = (JSON.parse(String(init!.body)) as Record<string, unknown>[])[0]!;
      expect(body.include_clickstream_data).toBeUndefined();
      const kind: Kind = u.pathname.includes("domain_rank_overview") ? "overview" : u.pathname.includes("ranked_keywords") ? "ranked_keywords" : "relevant_pages";
      const fx = await fixtureKeywordTransport().labsDomain(kind, { target: String(body.target), locationCode: 2840, languageCode: "en", limit: Number(body.limit) });
      return new Response(JSON.stringify({ status_code: 20000, tasks: [{ status_code: 20000, cost: 0.02, result: [fx.result] }] }));
    });
    expect(await runSeoJob(db, run.id, { now: freshNow() })).toEqual({ outcome: "done" });
    expect(logins).toHaveLength(3);
    expect(new Set(logins)).toEqual(new Set([login]));
    expect(paths.sort()).toEqual(["/v3/dataforseo_labs/google/domain_rank_overview/live", "/v3/dataforseo_labs/google/ranked_keywords/live", "/v3/dataforseo_labs/google/relevant_pages/live"]);
    expect(Number((await reload(run.id)).chargedUsd)).toBe(0);

    const gone = await mkDomain({ dataSource: "live", byo: true, estimate: "0" });
    vi.stubGlobal("fetch", async () => {
      throw new Error("no request may be made");
    });
    expect(await runSeoJob(db, gone.run.id, { now: freshNow() })).toEqual({ outcome: "failed" });
    expect(await reload(gone.run.id)).toMatchObject({ status: "failed", error: "byo_key_missing" });
  });

  it("15. a stale running domain run is reclaimed; a late settle from an older claim writes no snapshots", async () => {
    const { run } = await mkDomain();
    const t0 = freshNow();
    await db.update(seoRuns).set({ status: "running", startedAt: new Date(t0.getTime() - SEO_RUNS.staleRunningMs - 1000) }).where(eq(seoRuns.id, run.id));
    const fx = fixtureKeywordTransport();
    const slow: SeoRunTransport = {
      ...fx,
      labsDomain: async (kind, q) => {
        await db.update(seoRuns).set({ startedAt: new Date(t0.getTime() + 1000) }).where(eq(seoRuns.id, run.id));
        return fx.labsDomain(kind, q);
      },
    };
    expect(await runSeoJob(db, run.id, { now: t0, transport: slow })).toEqual({ outcome: "not_queued" });
    expect((await reload(run.id)).status).toBe("running");
    expect(await snapsOf(run.id)).toHaveLength(0);
  });

  it("17. the site is removed while its check is running: the run still settles, with its snapshots, charge and spend row consistent", async () => {
    const { run, site } = await mkDomain({ dataSource: "live", withSpend: true, estimate: "5.0000" });
    const t = domainT({ cost: 0.01 });
    const removing: SeoRunTransport = {
      ...t,
      labsDomain: async (kind, q) => {
        await db.delete(seoSites).where(eq(seoSites.id, site.id));
        return t.labsDomain(kind, q);
      },
    };
    expect(await runSeoJob(db, run.id, { now: freshNow(), transport: removing })).toEqual({ outcome: "done" });
    const r = await reload(run.id);
    expect(r).toMatchObject({ status: "done", siteId: null });
    expect(r.status).not.toBe("running");
    expect(Number(r.chargedUsd)).toBeGreaterThan(0);
    expect((await snapsOf(run.id)).map((x) => x.kind).sort()).toEqual(["overview", "ranked_keywords", "top_pages"]);
    const [spend] = await db.select().from(platformDfsSpend).where(eq(platformDfsSpend.id, run.spendId!));
    expect(Number(spend!.costUsd)).toBeCloseTo(0.03, 4);
  });

  it("16. the sweep fails a stale queued domain run with charge 0", async () => {
    const { run, org } = await mkDomain({ dataSource: "live", withSpend: true });
    const now = freshNow();
    await db.update(seoRuns).set({ createdAt: new Date(now.getTime() - SEO_RUNS.sweepQueuedAfterMs - 60_000) }).where(eq(seoRuns.id, run.id));
    expect((await sweepStaleSeoRuns(db, { now, orgIds: [org.orgId] })).failed).toBe(1);
    const r = await reload(run.id);
    expect(r).toMatchObject({ status: "failed", error: "stale" });
    expect(Number(r.chargedUsd)).toBe(0);
  });
});

const COMP = ["rival-a.example", "rival-b.example", "rival-c.example"];
/** SEO6: a competitor_suggest or keyword_gap run with its frozen set. */
async function mkComp(kind: "competitor_suggest" | "keyword_gap", p: { dataSource?: "fixture" | "live"; byo?: boolean; withSpend?: boolean; competitors?: string[] } = {}) {
  const org = await kit.makeOrg();
  const [site] = await db.insert(seoSites).values({ orgId: org.orgId, workspaceId: org.a, domain: "riverside.harbourlight.example", countryIso: "US", languageCode: "en" }).returning();
  const comps = p.competitors ?? COMP;
  const comp = await db.insert(seoSiteCompetitors).values(comps.map((domain) => ({ orgId: org.orgId, workspaceId: org.a, siteId: site!.id, domain, source: "typed" as const }))).returning();
  let spendId: string | null = null;
  if (p.withSpend) spendId = (await db.insert(platformDfsSpend).values({ kind: kind === "keyword_gap" ? "seo_gap" : "seo_competitors", costUsd: "0.1440" }).returning({ id: platformDfsSpend.id }))[0]!.id;
  const [run] = await db.insert(seoRuns).values({
    orgId: org.orgId, workspaceId: org.a, siteId: site!.id, kind, targetDomain: site!.domain, countryIso: "US", languageCode: "en",
    cacheKey: `${kind}|${Math.random()}`, dataSource: p.dataSource ?? "fixture", byo: p.byo ?? false, status: "queued",
    estimateChargeUsd: "0.2000", providerEstimateUsd: "0.144000", spendId, result: kind === "keyword_gap" ? { competitors: comps } : {},
  }).returning();
  return { org, site: site!, comp, run: run! };
}
/** Fixture answers with a cost per call; calls whose target1 is in `fail` throw (every call when `all`), `empty` answers with no rows. */
function gapT(p: { cost?: number; fail?: { target1: string; intersections: boolean }[]; all?: boolean; empty?: boolean; suggestEmpty?: boolean; calls?: { n: number } } = {}): SeoRunTransport {
  const fx = fixtureKeywordTransport();
  return {
    ...fx,
    fixture: false,
    labsCompetitors: async (q) => {
      if (p.calls) p.calls.n++;
      if (p.all) throw new DfsRetryableError(50000, "down");
      const r = await fx.labsCompetitors(q);
      return { result: p.suggestEmpty ? { total_count: 1, items: (r.result as { items: unknown[] }).items.slice(0, 1) } : r.result, costUsd: p.cost ?? 0 };
    },
    labsIntersection: async (q) => {
      if (p.calls) p.calls.n++;
      if (p.all || p.fail?.some((f) => f.target1 === q.target1 && f.intersections === q.intersections)) throw new DfsRetryableError(50000, "down");
      if (p.empty) return { result: { total_count: 0, items: [] }, costUsd: p.cost ?? 0 };
      return { ...(await fx.labsIntersection(q)), costUsd: p.cost ?? 0 };
    },
  };
}

describe("SEO6 competitor suggestions and keyword gap job", () => {
  it("1. suggest, fixture: done, one snapshot with 10 items and not the site itself, charge 0", async () => {
    const { run, site } = await mkComp("competitor_suggest");
    expect(await runSeoJob(db, run.id, { now: freshNow() })).toEqual({ outcome: "done" });
    expect(await reload(run.id)).toMatchObject({ status: "done", note: null });
    const snaps = await snapsOf(run.id);
    expect(snaps.map((x) => x.kind)).toEqual(["competitor_suggestions"]);
    const items = (snaps[0]!.payload as { items: { domain: string }[] }).items;
    expect(items).toHaveLength(10);
    expect(items.some((i) => i.domain === site.domain)).toBe(false);
    expect(Number((await reload(run.id)).chargedUsd)).toBe(0);
  });

  it("2. gap, fixture, 3 frozen competitors: done, one snapshot, every row has 3 cells, no requested key", async () => {
    const { run } = await mkComp("keyword_gap");
    expect(await runSeoJob(db, run.id, { now: freshNow() })).toEqual({ outcome: "done" });
    const r = await reload(run.id);
    expect(r.result).toEqual({ competitors: COMP });
    expect(r.result).not.toHaveProperty("requested");
    const snaps = await snapsOf(run.id);
    expect(snaps.map((x) => x.kind)).toEqual(["keyword_gap"]);
    const rows = (snaps[0]!.payload as { rows: { cells: unknown[] }[] }).rows;
    console.log("gap fixture rows", rows.length);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.cells).toHaveLength(3);
  });

  it("3. gap, competitor 2's behind call throws: done partial, missing listed, competitors kept, cost is the 5 answered calls", async () => {
    const { run } = await mkComp("keyword_gap", { dataSource: "live", withSpend: true });
    const t = gapT({ cost: 0.01, fail: [{ target1: COMP[1]!, intersections: true }] });
    expect(await runSeoJob(db, run.id, { now: freshNow(), transport: t })).toEqual({ outcome: "done" });
    const r = await reload(run.id);
    expect(r).toMatchObject({ status: "done", note: "partial", result: { competitors: COMP, missing: [COMP[1]] } });
    expect(Number(r.providerCostUsd)).toBeCloseTo(0.05, 6);
    const rows = ((await snapsOf(run.id))[0]!.payload as { rows: { cells: { state: string }[] }[] }).rows;
    expect(rows.every((x) => x.cells[1]!.state !== "not_top10")).toBe(true);
  });

  it("4. gap, all 6 calls throw: failed, charge 0, no snapshot, the asked set stays on the row", async () => {
    const { run } = await mkComp("keyword_gap", { dataSource: "live", withSpend: true });
    expect(await runSeoJob(db, run.id, { now: freshNow(), transport: gapT({ all: true }) })).toEqual({ outcome: "failed" });
    const r = await reload(run.id);
    expect(r).toMatchObject({ status: "failed", result: { competitors: COMP } });
    expect(Number(r.chargedUsd)).toBe(0);
    expect(await snapsOf(run.id)).toHaveLength(0);
  });

  it("5. gap, every call answers with no rows: done no_data, charged with markup (not above the estimate), a snapshot with no rows", async () => {
    const { run } = await mkComp("keyword_gap", { dataSource: "live", withSpend: true });
    expect(await runSeoJob(db, run.id, { now: freshNow(), transport: gapT({ cost: 0.012, empty: true }) })).toEqual({ outcome: "done" });
    const r = await reload(run.id);
    expect(r).toMatchObject({ status: "done", note: "no_data" });
    expect(Number(r.chargedUsd)).toBeGreaterThan(0);
    expect(Number(r.chargedUsd)).toBeLessThanOrEqual(0.2);
    expect((await snapsOf(run.id))[0]!.payload).toMatchObject({ rows: [] });
  });

  it("6. suggest, only the site itself comes back: done no_data, charged, items empty", async () => {
    const { run } = await mkComp("competitor_suggest", { dataSource: "live", withSpend: true });
    expect(await runSeoJob(db, run.id, { now: freshNow(), transport: gapT({ cost: 0.012, suggestEmpty: true }) })).toEqual({ outcome: "done" });
    const r = await reload(run.id);
    expect(r).toMatchObject({ status: "done", note: "no_data" });
    expect(Number(r.chargedUsd)).toBeGreaterThan(0);
    expect((await snapsOf(run.id))[0]!.payload).toMatchObject({ items: [] });
  });

  it("7. the site and one competitor are deleted while the check runs: the run settles with its frozen set, site_id null", async () => {
    const { run, site, comp } = await mkComp("keyword_gap", { dataSource: "live", withSpend: true });
    const t = gapT({ cost: 0.01 });
    const deleting: SeoRunTransport = {
      ...t,
      labsIntersection: async (q) => {
        await db.delete(seoSiteCompetitors).where(eq(seoSiteCompetitors.id, comp[0]!.id));
        await db.delete(seoSites).where(eq(seoSites.id, site.id));
        return t.labsIntersection(q);
      },
    };
    expect(await runSeoJob(db, run.id, { now: freshNow(), transport: deleting })).toEqual({ outcome: "done" });
    const r = await reload(run.id);
    expect(r).toMatchObject({ status: "done", siteId: null, result: { competitors: COMP } });
    expect(await snapsOf(run.id)).toHaveLength(1);
  });

  it("8. BYO: the org's key signs the calls, charge 0; a removed key fails the run as byo_key_missing without a request", async () => {
    const { run, org } = await mkComp("keyword_gap", { dataSource: "live", byo: true });
    const login = `byo-${Math.random().toString(36).slice(2, 8)}@example.com`;
    await kit.run(org.owner, "geogrid.byoKey.set", { login, password: `pw-${Math.random()}-SECRET` });
    const logins: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      if (!u.hostname.endsWith("dataforseo.com")) throw new Error(`unexpected request to ${u.hostname}`);
      logins.push(Buffer.from(String((init?.headers as Record<string, string>).authorization).replace("Basic ", ""), "base64").toString().split(":")[0]!);
      const body = (JSON.parse(String(init!.body)) as Record<string, unknown>[])[0]!;
      const fx = await fixtureKeywordTransport().labsIntersection({ target1: String(body.target1), target2: String(body.target2), intersections: body.intersections === true, filters: [], locationCode: 2840, languageCode: "en", limit: 100, orderBy: [] });
      return new Response(JSON.stringify({ status_code: 20000, tasks: [{ status_code: 20000, cost: 0.02, result: [fx.result] }] }));
    });
    expect(await runSeoJob(db, run.id, { now: freshNow() })).toEqual({ outcome: "done" });
    expect(logins).toHaveLength(6);
    expect(new Set(logins)).toEqual(new Set([login]));
    expect(Number((await reload(run.id)).chargedUsd)).toBe(0);
    const gone = await mkComp("keyword_gap", { dataSource: "live", byo: true });
    vi.stubGlobal("fetch", async () => {
      throw new Error("no request may be made");
    });
    expect(await runSeoJob(db, gone.run.id, { now: freshNow() })).toEqual({ outcome: "failed" });
    expect(await reload(gone.run.id)).toMatchObject({ status: "failed", error: "byo_key_missing" });
  });

  it("9. a stale running gap run is reclaimed; a late settle from an older claim inserts no snapshot", async () => {
    const { run } = await mkComp("keyword_gap");
    const t0 = freshNow();
    await db.update(seoRuns).set({ status: "running", startedAt: new Date(t0.getTime() - SEO_RUNS.staleRunningMs - 1000) }).where(eq(seoRuns.id, run.id));
    const fx = fixtureKeywordTransport();
    const slow: SeoRunTransport = {
      ...fx,
      labsIntersection: async (q) => {
        await db.update(seoRuns).set({ startedAt: new Date(t0.getTime() + 1000) }).where(eq(seoRuns.id, run.id));
        return fx.labsIntersection(q);
      },
    };
    expect(await runSeoJob(db, run.id, { now: t0, transport: slow })).toEqual({ outcome: "not_queued" });
    expect(await snapsOf(run.id)).toHaveLength(0);
  });

  it("10. the sweep fails a stale queued gap run with charge 0", async () => {
    const { run, org } = await mkComp("keyword_gap", { dataSource: "live", withSpend: true });
    const now = freshNow();
    await db.update(seoRuns).set({ createdAt: new Date(now.getTime() - SEO_RUNS.sweepQueuedAfterMs - 60_000) }).where(eq(seoRuns.id, run.id));
    expect((await sweepStaleSeoRuns(db, { now, orgIds: [org.orgId] })).failed).toBe(1);
    const r = await reload(run.id);
    expect(r).toMatchObject({ status: "failed", error: "stale" });
    expect(Number(r.chargedUsd)).toBe(0);
  });

  it("11. what is sent to DataForSEO: the exact bodies and paths, no clickstream", async () => {
    const sent: { path: string; body: Record<string, unknown> }[] = [];
    const capture = (async (input: string | URL, init?: RequestInit) => {
      sent.push({ path: new URL(String(input)).pathname, body: (JSON.parse(String(init!.body)) as Record<string, unknown>[])[0]! });
      return new Response(JSON.stringify({ status_code: 20000, tasks: [{ status_code: 20000, cost: 0.0103, result: [{ total_count: 0, items: [] }] }] }));
    }) as typeof fetch;
    const t = liveKeywordTransport({ fetch: capture, credentials: async () => ({ login: "x", password: "y" }) });
    const place = { targetDomain: "site.example", locationCode: 2840, languageCode: "en" };
    await runGapCalls(t, place, ["rival.example"]);
    await runSuggestCall(t, place);
    const order = ["first_domain_serp_element.etv,desc", "first_domain_serp_element.rank_group,asc", "keyword_data.keyword_info.search_volume,desc"];
    const top = ["first_domain_serp_element.rank_group", "<=", 10];
    const common = { target1: "rival.example", target2: "site.example", location_code: 2840, language_code: "en", item_types: ["organic"], limit: 100, order_by: order };
    const gap = sent.filter((x) => x.path === "/v3/dataforseo_labs/google/domain_intersection/live");
    expect(gap).toHaveLength(2);
    expect(gap.map((g) => g.body)).toContainEqual({ ...common, intersections: false, filters: [top] });
    expect(gap.map((g) => g.body)).toContainEqual({ ...common, intersections: true, filters: [top, "and", ["second_domain_serp_element.rank_group", ">", 10]] });
    const sug = sent.find((x) => x.path === "/v3/dataforseo_labs/google/competitors_domain/live")!;
    expect(sug.body).toEqual({ target: "site.example", location_code: 2840, language_code: "en", item_types: ["organic"], exclude_top_domains: true, limit: 11, order_by: ["intersections,desc", "avg_position,asc"] });
    expect(sent.some((x) => JSON.stringify(x.body).includes("include_clickstream_data"))).toBe(false);
  });
});

/** SEO4 planner runs. */
const CITIES = ["Austin", "Dallas", "New York", "Travis County", "Austin TX"].map((c) => `${c},Texas,United States`);
const SERVICES = Array.from({ length: 10 }, (_, i) => `service ${String.fromCharCode(97 + i)}`);
async function mkPlanner(p: { dataSource?: "fixture" | "live"; byo?: boolean; withSpend?: boolean; services?: string[]; orgId?: { org: Awaited<ReturnType<typeof kit.makeOrg>> } } = {}) {
  const org = p.orgId?.org ?? (await kit.makeOrg());
  const sel = plannerSelection({ services: p.services ?? SERVICES, cities: CITIES });
  let spendId: string | null = null;
  if (p.withSpend) spendId = (await db.insert(platformDfsSpend).values({ kind: "seo_planner", costUsd: "0.0900" }).returning({ id: platformDfsSpend.id }))[0]!.id;
  const [run] = await db.insert(seoRuns).values({
    orgId: org.orgId, workspaceId: org.a, kind: "planner", countryIso: "US", languageCode: SEO_PLANNER.languageCode,
    cacheKey: `planner|${Math.random()}`, dataSource: p.dataSource ?? "fixture", byo: p.byo ?? false, status: "queued",
    estimateChargeUsd: "0.1200", providerEstimateUsd: "0.090000", spendId, result: sel,
  }).returning();
  return { org, sel, run: run! };
}
type AdsArg = Parameters<SeoRunTransport["adsVolume"]>[0];
function adsT(p: { cost?: number; nulls?: boolean; fail?: boolean; log?: AdsArg[] } = {}): SeoRunTransport {
  const fx = fixtureKeywordTransport();
  return {
    ...fx,
    fixture: false,
    adsVolume: async (q) => {
      p.log?.push(q);
      if (p.fail) throw new DfsRetryableError(50000, "down");
      const r = await fx.adsVolume(q);
      return { items: p.nulls ? r.items.map((i) => ({ ...i, search_volume: null })) : r.items, costUsd: p.cost ?? 0 };
    },
  };
}
const resultOf = (r: { result: unknown }) => r.result as PlannerResult;

describe("SEO4 planner run job", () => {
  it("P1. fixture, 10 services x 5 cities: queued, running with started_at, done; 50 cells with a number; no ledger row, no Ads counter", async () => {
    const { run } = await mkPlanner();
    const now = freshNow();
    const counter = () => readCounter(db, "platform", ADS_COUNTER_KIND, now.toISOString().slice(0, 16));
    const before = await counter();
    expect(await runSeoJob(db, run.id, { now })).toEqual({ outcome: "done" });
    const r = await reload(run.id);
    expect(r).toMatchObject({ status: "done", note: null, startedAt: now });
    console.log("planner cells", resultOf(r).cells.length);
    expect(resultOf(r).cells).toHaveLength(50);
    expect(resultOf(r).cells.every((c) => typeof c.volume === "number")).toBe(true);
    expect(Number(r.chargedUsd)).toBe(0);
    expect(await counter()).toBe(before);
  });

  it("P2. live source with a call log: exactly one adsVolume call at the country code, no location name, only the sent keywords", async () => {
    const { run, sel } = await mkPlanner({ dataSource: "live", withSpend: true, services: ["crown", "bridge (x)", "implant"] });
    const log: AdsArg[] = [];
    expect(await runSeoJob(db, run.id, { now: freshNow(), transport: adsT({ log, cost: 0.09 }) })).toEqual({ outcome: "done" });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ locationCode: 2840, languageCode: "en" });
    expect(log[0]!.locationName).toBeUndefined();
    expect(log[0]!.keywords).toEqual(sel.keywords);
    expect(log[0]!.keywords).toHaveLength(10);
    expect(sel.cells.filter((c) => !c.sent)).toHaveLength(5);
    const cells = resultOf(await reload(run.id)).cells;
    expect(cells.filter((c) => !c.sent).every((c) => c.volume === null)).toBe(true);
  });

  it("P3. every answer has search_volume null: done with note no_data, 50 cells with null", async () => {
    const { run } = await mkPlanner({ dataSource: "live", withSpend: true });
    expect(await runSeoJob(db, run.id, { now: freshNow(), transport: adsT({ nulls: true, cost: 0.09 }) })).toEqual({ outcome: "done" });
    const r = await reload(run.id);
    expect(r).toMatchObject({ status: "done", note: "no_data" });
    expect(resultOf(r).cells).toHaveLength(50);
    expect(resultOf(r).cells.every((c) => c.volume === null)).toBe(true);
  });

  it("P4. the call throws: failed, charge 0, the requested selection is kept without values", async () => {
    const { run, sel } = await mkPlanner({ dataSource: "live", withSpend: true });
    expect(await runSeoJob(db, run.id, { now: freshNow(), transport: adsT({ fail: true }) })).toEqual({ outcome: "failed" });
    const r = await reload(run.id);
    expect(r.status).toBe("failed");
    expect(Number(r.chargedUsd)).toBe(0);
    expect(resultOf(r)).toEqual(sel);
  });

  it("P5. minute full in scope platform: deferred 60 s and still queued; with room it takes exactly one slot", async () => {
    const full = await mkPlanner({ dataSource: "live", withSpend: true });
    const now = freshNow();
    for (let i = 0; i < 10; i++) await bumpCounter(db, "platform", ADS_COUNTER_KIND, now.toISOString().slice(0, 16));
    const enq: number[] = [];
    const log: AdsArg[] = [];
    expect(await runSeoJob(db, full.run.id, { now, transport: adsT({ log }), enqueue: async (_id, sec) => void enq.push(sec) })).toEqual({ outcome: "deferred" });
    expect(enq).toEqual([60]);
    expect(log).toHaveLength(0);
    expect((await reload(full.run.id)).status).toBe("queued");

    const room = await mkPlanner({ dataSource: "live", withSpend: true });
    const t2 = freshNow();
    const counter = () => readCounter(db, "platform", ADS_COUNTER_KIND, t2.toISOString().slice(0, 16));
    const before = await counter();
    expect(await runSeoJob(db, room.run.id, { now: t2, clock: () => t2, transport: adsT({ cost: 0.09 }) })).toEqual({ outcome: "done" });
    expect(await counter()).toBe(before + 1);
  });

  it("P6. BYO: the org's credentials sign the one call, the platform counter is not taken, charge 0; a removed key fails with byo_key_missing", async () => {
    const org = await kit.makeOrg();
    const login = `byo-${Math.random().toString(36).slice(2, 8)}@example.com`;
    await kit.run(org.owner, "geogrid.byoKey.set", { login, password: `pw-${Math.random()}-SECRET` });
    const { run } = await mkPlanner({ dataSource: "live", byo: true, orgId: { org } });
    const logins: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      if (!u.hostname.endsWith("dataforseo.com")) throw new Error(`unexpected request to ${u.hostname}`);
      logins.push(Buffer.from(String((init?.headers as Record<string, string>).authorization).replace("Basic ", ""), "base64").toString().split(":")[0]!);
      const body = (JSON.parse(String(init!.body)) as Record<string, unknown>[])[0]!;
      expect(body.location_code).toBe(2840);
      const items = (await fixtureKeywordTransport().adsVolume({ keywords: body.keywords as string[], locationCode: 2840, languageCode: "en" })).items;
      return new Response(JSON.stringify({ status_code: 20000, tasks: [{ status_code: 20000, cost: 0.09, result: items }] }));
    });
    const now = freshNow();
    const counter = () => readCounter(db, "platform", ADS_COUNTER_KIND, now.toISOString().slice(0, 16));
    const before = await counter();
    expect(await runSeoJob(db, run.id, { now, clock: () => now })).toEqual({ outcome: "done" });
    expect(logins).toEqual([login]);
    expect(await counter()).toBe(before);
    expect(Number((await reload(run.id)).chargedUsd)).toBe(0);
    const gone = await mkPlanner({ dataSource: "live", byo: true });
    vi.stubGlobal("fetch", async () => {
      throw new Error("no request may be made");
    });
    expect(await runSeoJob(db, gone.run.id, { now: freshNow() })).toEqual({ outcome: "failed" });
    expect(await reload(gone.run.id)).toMatchObject({ status: "failed", error: "byo_key_missing" });
  });

  it("P7. a stale running planner run is reclaimed; a late settle from an older claim changes nothing", async () => {
    const { run } = await mkPlanner();
    const t0 = freshNow();
    await db.update(seoRuns).set({ status: "running", startedAt: new Date(t0.getTime() - SEO_RUNS.staleRunningMs - 1000) }).where(eq(seoRuns.id, run.id));
    const fx = fixtureKeywordTransport();
    const slow: SeoRunTransport = {
      ...fx,
      adsVolume: async (q) => {
        await db.update(seoRuns).set({ startedAt: new Date(t0.getTime() + 1000) }).where(eq(seoRuns.id, run.id));
        return fx.adsVolume(q);
      },
    };
    expect(await runSeoJob(db, run.id, { now: t0, transport: slow })).toEqual({ outcome: "not_queued" });
    const r = await reload(run.id);
    expect(r.status).toBe("running");
    expect(resultOf(r).cells.every((c) => c.volume === null)).toBe(true);
    expect(await runSeoJob(db, run.id, { now: new Date(t0.getTime() + SEO_RUNS.staleRunningMs + 5000) })).toEqual({ outcome: "done" });
  });

  it("P8. the sweep fails a stale queued planner run with charge 0", async () => {
    const { run, org } = await mkPlanner({ dataSource: "live", withSpend: true });
    const now = freshNow();
    await db.update(seoRuns).set({ createdAt: new Date(now.getTime() - SEO_RUNS.sweepQueuedAfterMs - 60_000) }).where(eq(seoRuns.id, run.id));
    expect((await sweepStaleSeoRuns(db, { now, orgIds: [org.orgId] })).failed).toBe(1);
    const r = await reload(run.id);
    expect(r).toMatchObject({ status: "failed", error: "stale" });
    expect(Number(r.chargedUsd)).toBe(0);
  });
});
