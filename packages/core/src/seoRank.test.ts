import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PgBoss } from "pg-boss";
import { eq, inArray, sql as dsql } from "drizzle-orm";
import * as schema from "@opengmb/db";
import { auditLog, createDb, gridConfigs, gridPoints, gridRuns, gridTasks, orgGridSettings, seoKeywordLists, seoSavedKeywords, seoSites, siteRankChecks } from "@opengmb/db";
import { SEO_RANK } from "./config/seo";
import { createDriverRegistry, fixtureDataForSeoTransport } from "./geogrid/drivers";
import { enqueueDueGridRuns, GRID_COLLECT_QUEUE, GRID_RUN_QUEUE, markReceivedAndCollect, processGridCollect, processGridRun, requestGridRuns } from "./geogrid/run";
import { MockGoogleClient } from "./google/mock-client";
import { setGeogridDriversForTests } from "./actions/geogrid";
import { loadRankView, type RankView } from "./seo/rank/read";
import { drizzle } from "drizzle-orm/postgres-js";
import type { Db } from "@opengmb/db";
import { sweepStaleGridTasks } from "./geogrid/sweep";
import { enqueueJobOnce, queueReady } from "./jobs";
import { isSiteGoneError, seoRankCheck, seoRankSave } from "./actions/seoRank";
import { workerAudit } from "./reviews/reply-state";
import { seoSitesGet } from "./actions/seoSites";
import { z } from "zod";
import { detachSiteRankTracker, enqueueDueSiteRankChecks, requestSiteRankCheck } from "./seo/rank/checks";
import { settleSiteRankCheck } from "./seo/rank/settle";
import { codeOf, makeKit, type Org } from "./testkit";

// SEO7: site rank tracker on the K4 engine. Fixture data only; no network.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
const kit = makeKit(db, new MockGoogleClient());
const boss = new PgBoss(url);
beforeAll(async () => {
  // Live-source runs draw on the shared platform daily cap; this file does not test the cap.
  vi.stubEnv("DFS_PLATFORM_DAILY_CAP_USD", "1000000000");
  await boss.start();
  await boss.createQueue(GRID_RUN_QUEUE);
  await boss.createQueue(GRID_COLLECT_QUEUE);
  await boss.createQueue(SEO_RANK.queue);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await boss.stop();
  await kit.deactivateAll();
  await sql.end();
});

async function mkSite(org: Org, domain: string): Promise<string> {
  const [s] = await db.insert(seoSites).values({ orgId: org.orgId, workspaceId: org.a, domain, countryIso: "US", languageCode: "en" }).returning({ id: seoSites.id });
  return s!.id;
}

/** The constraint a refused insert broke (the driver wraps the error; the name is on the cause). */
async function refusedBy(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const err = e as { cause?: { constraint_name?: string; message?: string }; message?: string };
    return err.cause?.constraint_name ?? err.cause?.message ?? err.message ?? "unknown";
  }
  return "accepted";
}

describe("SEO7 schema: the site_rank kind and its guards", () => {
  const base = (org: Org, userId: string) => ({
    orgId: org.orgId,
    workspaceId: org.a,
    keywords: ["plumber"],
    radiusM: 1000,
    targetName: "x.example",
    driverId: "dataforseo_serp" as const,
    createdBy: userId,
  });

  it("accepts a site tracker only with schedule manual, rank_schedule, no location and no centre", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSite(org, "schema1.example");
    const site = { ...base(org, org.manager.userId), kind: "site_rank" as const, gridSize: 1, siteId, countryIso: "US", searchLocationCode: 2840, targetDomain: "schema1.example" };
    // The old scheduler selects schedule <> 'manual': a site tracker must never carry a real value there.
    expect(await refusedBy(db.insert(gridConfigs).values({ ...site, schedule: "daily", rankSchedule: "daily" }))).toContain("grid_configs_quick_scan_manual_check");
    // A site tracker without its cadence is refused.
    expect(await refusedBy(db.insert(gridConfigs).values({ ...site, schedule: "manual" }))).toContain("grid_configs_rank_schedule_check");
    const ok = await db.insert(gridConfigs).values({ ...site, schedule: "manual", rankSchedule: "daily" }).returning({ id: gridConfigs.id });
    expect(ok).toHaveLength(1);
    // One tracker per site.
    expect(await refusedBy(db.insert(gridConfigs).values({ ...site, schedule: "manual", rankSchedule: "weekly" }))).toContain("grid_configs_site_rank_site_unique");
  });

  it("still refuses a centre-less non-site row, a rank_schedule on a K4 row, and the old bad shapes", async () => {
    const org = await kit.makeOrg();
    const loc = await org.mkLoc(org.a);
    const u = org.manager.userId;
    expect(await refusedBy(db.insert(gridConfigs).values({ ...base(org, u), kind: "keyword_rank", gridSize: 1, locationId: loc.row.id, schedule: "manual" }))).toContain("grid_configs_center_check");
    const k4 = { ...base(org, u), kind: "keyword_rank" as const, gridSize: 1, locationId: loc.row.id, centerLat: 1, centerLng: 2, schedule: "manual" as const };
    expect(await refusedBy(db.insert(gridConfigs).values({ ...k4, rankSchedule: "daily" }))).toContain("grid_configs_rank_schedule_check");
    // Exact: a K4 row with ONE null coordinate is refused (the old NOT NULL columns refused it too), and so is a site row with one set.
    expect(await refusedBy(db.insert(gridConfigs).values({ ...k4, centerLng: null }))).toContain("grid_configs_center_check");
    expect(await refusedBy(db.insert(gridConfigs).values({ ...k4, centerLat: null }))).toContain("grid_configs_center_check");
    const siteId = await mkSite(org, "schema-one-null.example");
    const siteRow = { ...base(org, u), kind: "site_rank" as const, gridSize: 1, siteId, countryIso: "US", searchLocationCode: 2840, schedule: "manual" as const, rankSchedule: "daily" as const };
    expect(await refusedBy(db.insert(gridConfigs).values({ ...siteRow, centerLat: 1 }))).toContain("grid_configs_center_check");
    expect(await refusedBy(db.insert(gridConfigs).values({ ...siteRow, centerLat: 1, centerLng: 2 }))).toContain("grid_configs_center_check");
    expect(await refusedBy(db.insert(gridConfigs).values({ ...base(org, u), kind: "tracker", gridSize: 1, locationId: loc.row.id, centerLat: 1, centerLng: 2 }))).toContain("grid_configs_grid_size_check");
    expect(await refusedBy(db.insert(gridConfigs).values({ ...base(org, u), kind: "quick_scan", gridSize: 3, centerLat: 1, centerLng: 2, schedule: "weekly" }))).toContain("grid_configs_quick_scan_manual_check");
    expect(await refusedBy(db.insert(gridConfigs).values({ ...base(org, u), kind: "tracker", gridSize: 3, centerLat: 1, centerLng: 2 }))).toContain("grid_configs_kind_location_check");
  });

  it("accepts every existing shape of row under the new constraints", async () => {
    const org = await kit.makeOrg();
    const loc = await org.mkLoc(org.a);
    const u = org.manager.userId;
    const c = { centerLat: 29.4, centerLng: -98.5 };
    const shapes = [
      { ...base(org, u), kind: "tracker" as const, gridSize: 5, locationId: loc.row.id, schedule: "weekly" as const, ...c },
      { ...base(org, u), kind: "tracker" as const, gridSize: 13, locationId: loc.row.id, schedule: "monthly" as const, ...c },
      { ...base(org, u), kind: "quick_scan" as const, gridSize: 3, schedule: "manual" as const, ...c },
      { ...base(org, u), kind: "keyword_rank" as const, gridSize: 1, locationId: loc.row.id, schedule: "daily" as const, ...c },
    ];
    for (const s of shapes) expect(await refusedBy(db.insert(gridConfigs).values(s))).toBe("accepted");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Engine: request, queue routing, results, settle
// ---------------------------------------------------------------------------------------------------------------
const fixtureReg = createDriverRegistry();
const PINGBACK = "https://worker.test";
const noAudit = async () => {};

async function mkTracker(org: Org, p: { domain: string; keywords: string[]; cityName?: string | null; schedule?: "daily" | "weekly" }) {
  const siteId = await mkSite(org, p.domain);
  const [c] = await db
    .insert(gridConfigs)
    .values({
      orgId: org.orgId,
      workspaceId: org.a,
      kind: "site_rank",
      keywords: p.keywords,
      gridSize: 1,
      radiusM: 1000,
      targetName: p.domain,
      targetDomain: p.domain,
      driverId: "dataforseo_serp",
      schedule: "manual",
      rankSchedule: p.schedule ?? "daily",
      siteId,
      countryIso: "US",
      searchLocationCode: 2840,
      searchLocationName: p.cityName ?? null,
      createdBy: org.manager.userId,
    })
    .returning({ id: gridConfigs.id });
  return { siteId, configId: c!.id };
}

const startCheck = (configId: string, org: Org, reg = fixtureReg) =>
  db.transaction((tx) => requestSiteRankCheck(tx, { configId, requestedBy: org.manager.userId, audit: noAudit, drivers: reg }));

const runsOf = (checkId: string) => db.select().from(gridRuns).where(eq(gridRuns.checkId, checkId));

async function jobCount(queue: string, runIds: string[]): Promise<number> {
  if (runIds.length === 0) return 0;
  const r = await db.execute(dsql`select count(*)::int as n from pgboss.job where name = ${queue} and data->>'runId' in (${dsql.join(runIds.map((i) => dsql`${i}`), dsql`, `)})`);
  return Number((r as unknown as { n: number }[])[0]!.n);
}

/** Submit a run and queue its collect, as a pingback would. */
async function submit(runId: string, reg = fixtureReg) {
  expect(await processGridRun(db, runId, { drivers: reg, pingbackBaseUrl: PINGBACK })).toBe("running");
  const [task] = await db.select().from(gridTasks).where(eq(gridTasks.runId, runId));
  await db.transaction((tx) => markReceivedAndCollect(tx, task!.id));
  return task!.id;
}
const collect = (taskId: string, reg = fixtureReg) => processGridCollect(db, taskId, { drivers: reg });
const checkOf = async (id: string) => (await db.select().from(siteRankChecks).where(eq(siteRankChecks.id, id)))[0]!;

describe("SEO7 engine: a site check on the K4 runs", () => {
  it("1. writes one check, one run per keyword on the site queue only, none on geogrid.run", async () => {
    const org = await kit.makeOrg();
    const { configId } = await mkTracker(org, { domain: "engine1.example", keywords: ["plumber austin", "water heater repair", "zzz absent term"] });
    const { check, reused } = await startCheck(configId, org);
    expect(reused).toBe(false);
    expect(check).toMatchObject({ status: "running", keywordCount: 3, dataSource: "fixture" });
    expect(Number(check.chargeEstimateUsd)).toBe(0);
    const runs = await runsOf(check.id);
    expect(runs).toHaveLength(3);
    const ids = runs.map((r) => r.id);
    expect(await jobCount(SEO_RANK.queue, ids)).toBe(3);
    expect(await jobCount(GRID_RUN_QUEUE, ids)).toBe(0);
  });

  it("2/3. collects organic positions only, settles the check once with a stored share of voice; an absent site counts with weight 0", async () => {
    const org = await kit.makeOrg();
    const { configId } = await mkTracker(org, { domain: "engine2.example", keywords: ["plumber austin", "water heater repair", "zzz absent term"] });
    const { check } = await startCheck(configId, org);
    const runs = await runsOf(check.id);
    for (const r of runs) expect(await collect(await submit(r.id))).toBe("done");
    const done = await checkOf(check.id);
    expect(done).toMatchObject({ status: "done", sovModel: "inverse-position-v1", sovBasis: "equal", sovCounted: 3, resultsMissing: 0 });
    expect(done.settledAt).not.toBeNull();
    const pts = await db.select({ kw: gridRuns.keyword, p: gridPoints }).from(gridPoints).innerJoin(gridRuns, eq(gridRuns.id, gridPoints.runId)).where(eq(gridRuns.checkId, check.id));
    expect(pts).toHaveLength(3);
    for (const { p } of pts) {
      expect(p.rank).toBeNull();
      expect(p.competitors).toEqual([]);
    }
    const byKw = Object.fromEntries(pts.map(({ kw, p }) => [kw, p.organicRank]));
    expect(byKw["zzz absent term"]).toBeNull();
    expect(byKw["plumber austin"]).toBeGreaterThan(0);
    const w = [1, 0.5, 0.3333, 0.25, 0.2, 0.1667, 0.1429, 0.125, 0.1111, 0.1, 0.0909, 0.0833];
    const expected = Math.round(((w[byKw["plumber austin"]! - 1]! + w[byKw["water heater repair"]! - 1]!) / 3) * 100 * 100) / 100;
    expect(Number(done.sovPercent)).toBeCloseTo(expected, 2);
  });

  it("4. a run refused at submit settles the check through failRun; all failed leaves a failed check with no share of voice", async () => {
    const org = await kit.makeOrg();
    const refusing = createDriverRegistry({
      source: () => "live",
      liveDataForSeo: () => ({ ...fixtureDataForSeoTransport(), taskPost: async () => ({ version: "x", status_code: 40000, status_message: "refused", cost: 0, tasks_count: 0, tasks: [] }) }),
    });
    const { configId } = await mkTracker(org, { domain: "engine4.example", keywords: ["one thing", "two things"] });
    const { check } = await startCheck(configId, org, refusing);
    for (const r of await runsOf(check.id)) expect(await processGridRun(db, r.id, { drivers: refusing, pingbackBaseUrl: PINGBACK })).toBe("failed");
    const c = await checkOf(check.id);
    expect(c).toMatchObject({ status: "failed", sovPercent: null, resultsMissing: 2 });
    for (const r of await runsOf(check.id)) expect(Number(r.costChargedUsd)).toBe(0);
  });

  it("5. settle is idempotent, and two last runs settling at once settle the check exactly once", async () => {
    const org = await kit.makeOrg();
    const { configId } = await mkTracker(org, { domain: "engine5.example", keywords: ["alpha service", "beta service", "gamma service"] });
    const { check } = await startCheck(configId, org);
    const runs = await runsOf(check.id);
    const tasks = [];
    for (const r of runs) tasks.push(await submit(r.id));
    expect(await collect(tasks[0]!)).toBe("done");
    expect((await checkOf(check.id)).status).toBe("running");
    await Promise.all([collect(tasks[1]!), collect(tasks[2]!)]);
    const first = await checkOf(check.id);
    expect(first.status).toBe("done");
    expect(await db.transaction((tx) => settleSiteRankCheck(tx, check.id))).toBe(false);
    expect((await checkOf(check.id)).sovPercent).toBe(first.sovPercent);
    const audits = await kit.auditRows(org.orgId, "seo.rank.check_settled");
    expect(audits.filter((a) => (a.after as { checkId?: string }).checkId === check.id)).toHaveLength(1);
  });

  it("6. volumes come from stored list numbers, are snapshotted at request, and later changes never touch a stored check", async () => {
    const org = await kit.makeOrg();
    const { configId } = await mkTracker(org, { domain: "engine6.example", keywords: ["alpha service", "beta service", "gamma service"] });
    const [list] = await db.insert(seoKeywordLists).values({ orgId: org.orgId, workspaceId: org.a, name: "vols", countryIso: "US", languageCode: "en" }).returning({ id: seoKeywordLists.id });
    const rows = [["alpha service", 100], ["beta service", 300]] as const;
    await db.insert(seoSavedKeywords).values(rows.map(([keyword, v]) => ({ orgId: org.orgId, workspaceId: org.a, listId: list!.id, keyword, metrics: { searchVolume: v, localVolume: 5 }, metricsAt: new Date() })));
    const { check } = await startCheck(configId, org);
    expect(check.keywords).toEqual([{ keyword: "alpha service", volume: 100 }, { keyword: "beta service", volume: 300 }, { keyword: "gamma service", volume: null }]);
    for (const r of await runsOf(check.id)) await collect(await submit(r.id));
    const done = await checkOf(check.id);
    expect(done).toMatchObject({ status: "done", sovBasis: "volume", sovCounted: 2 });
    const before = done.sovPercent;
    await db.update(seoSavedKeywords).set({ metrics: { searchVolume: 1 } }).where(eq(seoSavedKeywords.listId, list!.id));
    expect((await checkOf(check.id)).sovPercent).toBe(before);
  });

  it("6b. a city tracker never falls back to the national volume", async () => {
    const org = await kit.makeOrg();
    const { configId } = await mkTracker(org, { domain: "engine6b.example", keywords: ["alpha service"], cityName: "Austin,Texas,United States" });
    const [list] = await db.insert(seoKeywordLists).values({ orgId: org.orgId, workspaceId: org.a, name: "national", countryIso: "US", languageCode: "en" }).returning({ id: seoKeywordLists.id });
    await db.insert(seoSavedKeywords).values({ orgId: org.orgId, workspaceId: org.a, listId: list!.id, keyword: "alpha service", metrics: { searchVolume: 900 }, metricsAt: new Date() });
    const { check } = await startCheck(configId, org);
    expect(check.keywords).toEqual([{ keyword: "alpha service", volume: null }]);
  });

  it("7. the geo-grid tools do not see a site tracker or its runs", async () => {
    const org = await kit.makeOrg();
    const { configId } = await mkTracker(org, { domain: "engine7.example", keywords: ["alpha service"] });
    const { check } = await startCheck(configId, org);
    const [run] = await runsOf(check.id);
    expect(await codeOf(kit.run(org.manager, "geogrid.run", { configId }))).toBe("NOT_FOUND");
    expect(await codeOf(kit.run(org.manager, "geogrid.configs.update", { id: configId, active: false }))).toBe("NOT_FOUND");
    expect(await codeOf(kit.run(org.manager, "geogrid.configs.delete", { id: configId }))).toBe("NOT_FOUND");
    expect(await codeOf(kit.run(org.manager, "geogrid.runs.get", { runId: run!.id }))).toBe("NOT_FOUND");
    expect(await codeOf(kit.run(org.manager, "geogrid.configs.list", { kind: "site_rank" }))).toBe("INVALID_INPUT");
    expect(await codeOf(kit.run(org.manager, "geogrid.runs.list", { kind: "site_rank" }))).toBe("INVALID_INPUT");
    const listed = await kit.run<{ configs: { id: string }[] }>(org.manager, "geogrid.configs.list", {});
    expect(listed.configs.map((c) => c.id)).not.toContain(configId);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Schedule, removal, sweep repair, and the old-worker guards
// ---------------------------------------------------------------------------------------------------------------
const liveReg = createDriverRegistry({ source: () => "live", liveDataForSeo: () => fixtureDataForSeoTransport() });
const noAlert = async () => {};
const checksOf = (configId: string) => db.select().from(siteRankChecks).where(eq(siteRankChecks.configId, configId));
const runsOfConfig = (configId: string) => db.select().from(gridRuns).where(eq(gridRuns.configId, configId));
const settleAll = async (checkId: string, reg = fixtureReg) => {
  for (const r of await runsOf(checkId)) if (r.status === "queued") await collect(await submit(r.id, reg), reg);
};

describe("SEO7 schedule and the old-worker guards", () => {
  it("1. the unchanged K4 scheduler never selects, runs or strands a site tracker", async () => {
    const org = await kit.makeOrg();
    const { configId } = await mkTracker(org, { domain: "sched1.example", keywords: ["alpha service", "beta service"] });
    const [cfg] = await db.select().from(gridConfigs).where(eq(gridConfigs.id, configId));
    expect(cfg).toMatchObject({ schedule: "manual", rankSchedule: "daily", active: true, lastScheduledAt: null });
    const r = await enqueueDueGridRuns(db, { drivers: fixtureReg, orgIds: [org.orgId], alert: noAlert });
    expect(r).toMatchObject({ checked: 0, enqueued: 0, skippedBudget: 0 });
    expect(await runsOfConfig(configId)).toHaveLength(0);
    expect(await checksOf(configId)).toHaveLength(0);
    // Whatever the new scheduler does, no site run is ever queued for the old run queue.
    const now = new Date();
    await enqueueDueSiteRankChecks(db, { drivers: fixtureReg, orgIds: [org.orgId], now, alert: noAlert });
    expect(await jobCount(GRID_RUN_QUEUE, (await runsOfConfig(configId)).map((x) => x.id))).toBe(0);
  });

  it("2. the new scheduler makes one check per period, none while one is in flight, and respects weekly", async () => {
    const org = await kit.makeOrg();
    const daily = await mkTracker(org, { domain: "sched2a.example", keywords: ["alpha service", "beta service"] });
    const weekly = await mkTracker(org, { domain: "sched2b.example", keywords: ["alpha service"], schedule: "weekly" });
    const now = new Date();
    const first = await enqueueDueSiteRankChecks(db, { drivers: fixtureReg, orgIds: [org.orgId], now, alert: noAlert });
    expect(first).toMatchObject({ checked: 2, enqueued: 2 });
    expect(await enqueueDueSiteRankChecks(db, { drivers: fixtureReg, orgIds: [org.orgId], now, alert: noAlert })).toMatchObject({ enqueued: 0 });
    expect(await checksOf(daily.configId)).toHaveLength(1);
    for (const c of [...(await checksOf(daily.configId)), ...(await checksOf(weekly.configId))]) await settleAll(c.id);
    const later = new Date(now.getTime() + 24 * 3_600_000);
    expect(await enqueueDueSiteRankChecks(db, { drivers: fixtureReg, orgIds: [org.orgId], now: later, alert: noAlert })).toMatchObject({ enqueued: 1 });
    expect(await checksOf(daily.configId)).toHaveLength(2);
    expect(await checksOf(weekly.configId)).toHaveLength(1);
  });

  it("3. a paused tracker and a detached tracker are never scheduled", async () => {
    const org = await kit.makeOrg();
    const a = await mkTracker(org, { domain: "sched3a.example", keywords: ["alpha service"] });
    const b = await mkTracker(org, { domain: "sched3b.example", keywords: ["alpha service"] });
    await db.update(gridConfigs).set({ active: false }).where(eq(gridConfigs.id, a.configId));
    await db.update(gridConfigs).set({ siteId: null }).where(eq(gridConfigs.id, b.configId));
    const r = await enqueueDueSiteRankChecks(db, { drivers: fixtureReg, orgIds: [org.orgId], alert: noAlert });
    expect(r).toMatchObject({ checked: 0, enqueued: 0 });
    expect(await checksOf(a.configId)).toHaveLength(0);
    expect(await checksOf(b.configId)).toHaveLength(0);
  });

  it("4. a check that cannot be afforded is skipped whole: one skipped row, no runs, the audit, the schedule mark", async () => {
    const org = await kit.makeOrg();
    const { configId, siteId } = await mkTracker(org, { domain: "sched4.example", keywords: ["alpha service", "beta service", "gamma service"] });
    await db.insert(orgGridSettings).values({ orgId: org.orgId, monthlyBudgetUsd: "0.00", markupPercent: "28" });
    const r = await enqueueDueSiteRankChecks(db, { drivers: fixtureReg, orgIds: [org.orgId], alert: noAlert });
    expect(r).toMatchObject({ checked: 1, enqueued: 0, skipped: 1 });
    const checks = await checksOf(configId);
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ status: "skipped", skipReason: "budget_exceeded" });
    expect(await runsOfConfig(configId)).toHaveLength(0);
    expect((await kit.auditRows(org.orgId, "geogrid.schedule_skipped")).filter((a) => a.entityId === siteId)).toHaveLength(1);
    const [cfg] = await db.select().from(gridConfigs).where(eq(gridConfigs.id, configId));
    expect(cfg!.lastScheduledAt).not.toBeNull();
  });

  it("4b. the platform cap skips a live check whole", async () => {
    const org = await kit.makeOrg();
    const { configId } = await mkTracker(org, { domain: "sched4b.example", keywords: ["alpha service", "beta service"] });
    vi.stubEnv("DFS_PLATFORM_DAILY_CAP_USD", "0.001");
    try {
      const r = await enqueueDueSiteRankChecks(db, { drivers: liveReg, orgIds: [org.orgId], alert: noAlert });
      expect(r).toMatchObject({ skipped: 1, enqueued: 0 });
    } finally {
      vi.stubEnv("DFS_PLATFORM_DAILY_CAP_USD", "1000000000");
    }
    expect((await checksOf(configId)).map((c) => [c.status, c.skipReason])).toEqual([["skipped", "platform_cap_exceeded"]]);
    expect(await runsOfConfig(configId)).toHaveLength(0);
  });
});

describe("SEO7 removal and sweep repair", () => {
  it("5. removal fails queued runs at $0, leaves a running run to settle, detaches and never deletes", async () => {
    const org = await kit.makeOrg();
    const { configId } = await mkTracker(org, { domain: "remove5.example", keywords: ["alpha service", "beta service"] });
    const { check } = await startCheck(configId, org);
    const [first, second] = await runsOf(check.id);
    const taskId = await submit(first!.id);
    const out = await db.transaction((tx) => detachSiteRankTracker(tx, { configId }));
    expect(out.cancelled).toBe(1);
    const [cfg] = await db.select().from(gridConfigs).where(eq(gridConfigs.id, configId));
    expect(cfg).toMatchObject({ active: false, siteId: null });
    const [cancelled] = await db.select().from(gridRuns).where(eq(gridRuns.id, second!.id));
    expect(cancelled).toMatchObject({ status: "failed", error: "cancelled: tracker removed" });
    expect(Number(cancelled!.costChargedUsd)).toBe(0);
    expect((await db.select().from(gridRuns).where(eq(gridRuns.id, first!.id)))[0]!.status).toBe("running");
    expect((await checkOf(check.id)).status).toBe("running");
    // The run that was already bought collects and settles; the cancelled one is a missing result.
    expect(await collect(taskId)).toBe("done");
    expect(await checkOf(check.id)).toMatchObject({ status: "done", resultsMissing: 1 });
    expect(await runsOfConfig(configId)).toHaveLength(2);
    // Nothing queued is left for a worker to start: processing the cancelled run does nothing.
    expect(await processGridRun(db, second!.id, { drivers: fixtureReg, pingbackBaseUrl: PINGBACK })).toBe("skipped");
  });

  it("6a. the sweep settles a check left running whose runs have all settled", async () => {
    const org = await kit.makeOrg();
    const { configId } = await mkTracker(org, { domain: "repair6a.example", keywords: ["alpha service", "beta service"] });
    const { check } = await startCheck(configId, org);
    await settleAll(check.id);
    const done = await checkOf(check.id);
    await db.update(siteRankChecks).set({ status: "running", settledAt: null, sovPercent: null, sovBasis: null, sovModel: null, sovCounted: null }).where(eq(siteRankChecks.id, check.id));
    const r = await sweepStaleGridTasks(db, { orgIds: [org.orgId] });
    expect(r.repaired).toBe(1);
    expect(await checkOf(check.id)).toMatchObject({ status: "done", sovPercent: done.sovPercent });
  });

  it("6b. a stuck check (a run still queued, a run that never reached the provider) is failed at $0 and the next check can start", async () => {
    const org = await kit.makeOrg();
    const { configId } = await mkTracker(org, { domain: "repair6b.example", keywords: ["alpha service", "beta service"] });
    const { check } = await startCheck(configId, org);
    const [queued, midSubmit] = await runsOf(check.id);
    await db.update(gridRuns).set({ status: "running" }).where(eq(gridRuns.id, midSubmit!.id));
    await db.insert(gridTasks).values({ orgId: org.orgId, runId: midSubmit!.id, row: 0, col: 0, tokenHash: "x" });
    // Too early: nothing is stuck yet.
    expect((await sweepStaleGridTasks(db, { orgIds: [org.orgId] })).repaired).toBe(0);
    expect((await checkOf(check.id)).status).toBe("running");
    const later = new Date(Date.now() + SEO_RANK.stuckCheckAfterMs + 60_000);
    expect((await sweepStaleGridTasks(db, { orgIds: [org.orgId], now: later })).repaired).toBeGreaterThanOrEqual(2);
    for (const id of [queued!.id, midSubmit!.id]) {
      const [r] = await db.select().from(gridRuns).where(eq(gridRuns.id, id));
      expect(r).toMatchObject({ status: "failed", error: "stuck: no result" });
      expect(Number(r!.costChargedUsd)).toBe(0);
    }
    expect(await checkOf(check.id)).toMatchObject({ status: "failed", resultsMissing: 2 });
    // Nothing was ever handed to the provider for these runs, and none is marked as bought afterwards.
    const stuckTasks = await db.select().from(gridTasks).where(inArray(gridTasks.runId, [queued!.id, midSubmit!.id]));
    expect(stuckTasks.map((x) => x.status)).toEqual(["failed"]);
    expect(await enqueueDueSiteRankChecks(db, { drivers: fixtureReg, orgIds: [org.orgId], now: later, alert: noAlert })).toMatchObject({ enqueued: 1 });
    expect(await checksOf(configId)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------------------------------------------
type Saved = { keywordCount: number; schedule: string | null; active: boolean; projectedMonthlyUsd: number | null; perCheckUsd: number | null; added: number; removed: boolean; skipped: { keyword: string; reason: string }[]; skippedCount: number };
type Checked = { checkId: string; status: string; reused: boolean; chargedUsd: number };
type Got = { rank: RankView | null };
const CITY = "Austin,Texas,United States";
const kws = (n: number, p = "service") => Array.from({ length: n }, (_, i) => `${p} number ${i + 1}`);
async function mkSiteVia(org: Org, domain: string): Promise<string> {
  return (await kit.run<{ siteId: string }>(org.manager, "seo.sites.save", { workspaceId: org.a, domain, countryIso: "US" })).siteId;
}
const save = (org: Org, siteId: string, extra: object = {}) => kit.run<Saved>(org.manager, "seo.rank.save", { siteId, maxChargeUsd: 100, ...extra });
const rankOf = async (org: Org, siteId: string, actor = org.manager, extra: object = {}) => (await kit.run<Got>(actor, "seo.sites.get", { siteId, view: "rank", ...extra })).rank!;
const withLive = async <T>(fn: () => Promise<T>): Promise<T> => {
  setGeogridDriversForTests(liveReg);
  try {
    return await fn();
  } finally {
    setGeogridDriversForTests(null);
  }
};
async function finishCheck(checkId: string, reg = fixtureReg) {
  for (const r of await runsOf(checkId)) if (r.status === "queued") await collect(await submit(r.id, reg), reg);
}

describe("SEO7 actions", () => {
  it("1. create: 50 keywords, one city, daily; the old-worker guard is in the row", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSiteVia(org, "act1.example");
    const out = await save(org, siteId, { keywords: kws(50), city: CITY, schedule: "daily", maxChargeUsd: 5 });
    expect(out).toMatchObject({ keywordCount: 50, schedule: "daily", active: true, added: 50, removed: false, perCheckUsd: 0, projectedMonthlyUsd: 0 });
    const [cfg] = await db.select().from(gridConfigs).where(eq(gridConfigs.siteId, siteId));
    expect(cfg).toMatchObject({ kind: "site_rank", schedule: "manual", rankSchedule: "daily", searchLocationCode: 1026201, searchLocationName: CITY, targetDomain: "act1.example", countryIso: "US", siteId });
    // The same keyword set in another order, or with other spacing and case, is the same set: nothing is added.
    const again = await save(org, siteId, { keywords: [...kws(50)].reverse().map((k) => ` ${k.toUpperCase()} `) });
    expect(again).toMatchObject({ keywordCount: 50, added: 0 });
    expect(await db.select().from(gridConfigs).where(eq(gridConfigs.siteId, siteId))).toHaveLength(1);
  });

  it("2. price gate: a live monthly price above maxChargeUsd is refused, and maxChargeUsd is required to start a charge", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSiteVia(org, "act2.example");
    await withLive(async () => {
      const e = await kit.run(org.manager, "seo.rank.save", { siteId, keywords: kws(50), maxChargeUsd: 1 }).catch((x: Error) => x);
      expect((e as Error).message).toContain("The monthly price is now $3.60");
      expect(await codeOf(kit.run(org.manager, "seo.rank.save", { siteId, keywords: kws(50) }))).toBe("INVALID_INPUT");
      const ok = await save(org, siteId, { keywords: kws(50), maxChargeUsd: 3.6 });
      expect(ok).toMatchObject({ projectedMonthlyUsd: 3.6, perCheckUsd: 0.12 }); // FX3: 50 x $0.0024, three SERP pages a keyword
      // A weekly tracker is cheaper; moving back to daily raises the charge and needs the maximum again.
      await save(org, siteId, { schedule: "weekly", maxChargeUsd: 0.52 });
      expect(await codeOf(kit.run(org.manager, "seo.rank.save", { siteId, schedule: "daily" }))).toBe("INVALID_INPUT");
      // Pausing needs no maximum; resuming does.
      expect(await kit.run<Saved>(org.manager, "seo.rank.save", { siteId, active: false })).toMatchObject({ active: false });
      expect(await codeOf(kit.run(org.manager, "seo.rank.save", { siteId, active: true }))).toBe("INVALID_INPUT");
    });
    expect(await db.select().from(gridConfigs).where(eq(gridConfigs.siteId, siteId))).toHaveLength(1);
  });

  it("3. edits: cap, remove, list import, operators, city", async () => {
    const org = await kit.makeOrg();
    const other = await kit.makeOrg();
    const siteId = await mkSiteVia(org, "act3.example");
    await save(org, siteId, { keywords: kws(98) });
    expect(await codeOf(kit.run(org.manager, "seo.rank.save", { siteId, add: kws(3, "extra"), maxChargeUsd: 100 }))).toBe("INVALID_INPUT");
    const removed = await save(org, siteId, { remove: ["SERVICE number 1"] });
    expect(removed.keywordCount).toBe(97);
    const [list] = await db.insert(seoKeywordLists).values({ orgId: org.orgId, workspaceId: org.a, name: "import", countryIso: "US", languageCode: "en" }).returning({ id: seoKeywordLists.id });
    await db.insert(seoSavedKeywords).values(["imported one", "imported two"].map((keyword) => ({ orgId: org.orgId, workspaceId: org.a, listId: list!.id, keyword })));
    expect(await save(org, siteId, { fromListId: list!.id })).toMatchObject({ keywordCount: 99, added: 2 });
    const [foreign] = await db.insert(seoKeywordLists).values({ orgId: other.orgId, workspaceId: other.a, name: "foreign", countryIso: "US", languageCode: "en" }).returning({ id: seoKeywordLists.id });
    expect(await codeOf(kit.run(org.manager, "seo.rank.save", { siteId, fromListId: foreign!.id, maxChargeUsd: 100 }))).toBe("NOT_FOUND");
    const op = await kit.run(org.manager, "seo.rank.save", { siteId, add: ["site:rival.example plumber"], maxChargeUsd: 100 }).catch((x: Error) => x);
    expect((op as Error).message).toContain("Search operators like site: are not allowed");
    const bad = await kit.run(org.manager, "seo.rank.save", { siteId, city: "Nowhere,Texas,United States", maxChargeUsd: 100 }).catch((x: Error) => x);
    expect((bad as Error).message).toContain("Pick a city from the list");
    expect(await save(org, siteId, { city: CITY })).toMatchObject({ active: true });
    expect(await save(org, siteId, { city: null })).toMatchObject({ active: true });
    const [cfg] = await db.select().from(gridConfigs).where(eq(gridConfigs.siteId, siteId));
    expect(cfg).toMatchObject({ searchLocationName: null, searchLocationCode: 2840 });
  });

  it("4/5. check: first runs, a repeat reuses it for $0, a paused tracker is refused, two at once make one check", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSiteVia(org, "act4.example");
    await save(org, siteId, { keywords: kws(4) });
    const first = await kit.run<Checked>(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 });
    expect(first).toMatchObject({ reused: false, status: "running", chargedUsd: 0 });
    const second = await kit.run<Checked>(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 });
    expect(second).toMatchObject({ reused: true, chargedUsd: 0, checkId: first.checkId });
    await finishCheck(first.checkId);
    await save(org, siteId, { active: false });
    const e = await kit.run(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 }).catch((x: Error) => x);
    expect((e as Error).message).toContain("Resume the tracker first");
    await save(org, siteId, { active: true });
    const [a, b] = await Promise.all([
      kit.run<Checked>(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 }),
      kit.run<Checked>(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 }),
    ]);
    expect(a.checkId).toBe(b.checkId);
    expect([a.reused, b.reused].sort()).toEqual([false, true]);
    const [cfg] = await db.select().from(gridConfigs).where(eq(gridConfigs.siteId, siteId));
    expect(await checksOf(cfg!.id)).toHaveLength(2);
    expect(await runsOfConfig(cfg!.id)).toHaveLength(8);
  });

  it("4b. check price: a live price above maxChargeUsd is refused before anything is written", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSiteVia(org, "act4b.example");
    await save(org, siteId, { keywords: kws(50) });
    await withLive(async () => {
      const e = await kit.run(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 0.05 }).catch((x: Error) => x);
      expect((e as Error).message).toContain("The price is now $0.12");
    });
    const [cfg] = await db.select().from(gridConfigs).where(eq(gridConfigs.siteId, siteId));
    expect(await checksOf(cfg!.id)).toHaveLength(0);
  });

  it("6. read: positions, history, change, the stored share of voice and the next check; a viewer sees no money", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSiteVia(org, "act6.example");
    await save(org, siteId, { keywords: [...kws(49), "zzz not ranked"], city: CITY });
    const empty = await rankOf(org, siteId);
    expect(empty).toMatchObject({ pending: false, checks: [] });
    expect(empty.keywords).toHaveLength(50);
    expect(empty.keywords[0]).toMatchObject({ latest: null, previous: null, change: null, history: [] });
    const started = await kit.run<Checked>(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 });
    expect((await rankOf(org, siteId)).pending).toBe(true);
    await finishCheck(started.checkId);
    const rank = await rankOf(org, siteId);
    expect(rank.pending).toBe(false);
    expect(rank.tracker).toMatchObject({ city: CITY, schedule: "daily", active: true });
    expect(rank.tracker!.nextRunAt).not.toBeNull();
    expect(rank.checks).toHaveLength(1);
    expect(rank.checks[0]).toMatchObject({ status: "done", keywordCount: 50, sovBasis: "equal" });
    expect(rank.checks[0]!.sovPercent).toBeGreaterThan(0);
    const today = new Date().toISOString().slice(0, 10);
    const ranked = rank.keywords.filter((k) => k.latest?.position != null);
    expect(ranked).toHaveLength(49);
    expect(ranked[0]!.history).toEqual([{ date: today, position: ranked[0]!.latest!.position }]);
    expect(ranked[0]!.latest!.url).toMatch(/^https:\/\//);
    const absent = rank.keywords.find((k) => k.keyword === "zzz not ranked")!;
    expect(absent.latest).toMatchObject({ date: today, position: null });
    // While a new check runs, the last result stays.
    await kit.run<Checked>(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 });
    const during = await rankOf(org, siteId);
    expect(during.pending).toBe(true);
    expect(during.keywords.filter((k) => k.latest?.position != null)).toHaveLength(49);
    const asViewer = await rankOf(org, siteId, org.viewerA);
    expect(asViewer.quote).toBeNull();
    expect(JSON.stringify(asViewer)).not.toMatch(/Usd/);
    const asManager = await rankOf(org, siteId);
    expect(asManager.quote).toMatchObject({ perCheckUsd: 0, listPerCheckUsd: 0.12, listMonthlyUsd: 3.6, byo: false, source: "fixture" });
  });

  it("7. the read runs the same number of statements for 5 and for 50 keywords", async () => {
    const counting = (n: { v: number }) => drizzle(sql, { logger: { logQuery: () => void n.v++ } }) as unknown as Db;
    const measure = async (count: number) => {
      const org = await kit.makeOrg();
      const siteId = await mkSiteVia(org, `count${count}.example`);
      await save(org, siteId, { keywords: kws(count) });
      const started = await kit.run<Checked>(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 });
      await finishCheck(started.checkId);
      const n = { v: 0 };
      const view = await counting(n).transaction((tx) => loadRankView(tx, org.manager, { site: { id: siteId }, drivers: fixtureReg }));
      expect(view.keywords).toHaveLength(count);
      return n.v;
    };
    const small = await measure(5);
    const big = await measure(50);
    expect(small).toBeGreaterThan(0);
    expect(big).toBe(small);
  });

  it("8. removing the site detaches the tracker first and keeps its runs", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSiteVia(org, "act8.example");
    await save(org, siteId, { keywords: kws(3) });
    const savedConfigId = (await db.select().from(gridConfigs).where(eq(gridConfigs.siteId, siteId)))[0]!.id;
    const started = await kit.run<Checked>(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 });
    await kit.run(org.manager, "seo.sites.remove", { siteId });
    const [cfg] = await db.select().from(gridConfigs).where(eq(gridConfigs.id, savedConfigId));
    expect(cfg).toMatchObject({ active: false, siteId: null });
    expect(await runsOfConfig(savedConfigId)).toHaveLength(3);
    expect((await runsOf(started.checkId)).every((r) => r.status === "failed")).toBe(true);
  });

  it("9. nothing crosses organizations or roles", async () => {
    const org = await kit.makeOrg();
    const other = await kit.makeOrg();
    const siteId = await mkSiteVia(org, "act9.example");
    await save(org, siteId, { keywords: kws(2) });
    expect(await codeOf(kit.run(other.manager, "seo.rank.save", { siteId, keywords: ["a b"], maxChargeUsd: 1 }))).toBe("NOT_FOUND");
    expect(await codeOf(kit.run(other.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 }))).toBe("NOT_FOUND");
    expect(await codeOf(kit.run(other.manager, "seo.sites.get", { siteId, view: "rank" }))).toBe("NOT_FOUND");
    expect(await codeOf(kit.run(org.viewerA, "seo.rank.save", { siteId, keywords: ["a b"], maxChargeUsd: 1 }))).toBe("FORBIDDEN");
    expect(await codeOf(kit.run(org.viewerA, "seo.rank.check", { siteId, maxChargeUsd: 1 }))).toBe("FORBIDDEN");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Fix pass 1: repair, ids, workspace delete, statement counts, pause, scheduler, import
// ---------------------------------------------------------------------------------------------------------------
const runsOfOrg = (orgId: string) => db.select().from(gridRuns).where(eq(gridRuns.orgId, orgId));
const cfgIdOf = async (siteId: string) => (await db.select().from(gridConfigs).where(eq(gridConfigs.siteId, siteId)))[0]!.id;
const FAR = () => new Date(Date.now() + SEO_RANK.stuckCheckAfterMs + 3_600_000);

describe("SEO7 H1: the repair never fails what was bought", () => {
  it("a received task is never failed by the repair: its collect is queued again and the run then finishes", async () => {
    const org = await kit.makeOrg();
    const { configId } = await mkTracker(org, { domain: "h1a.example", keywords: ["alpha service", "beta service"] });
    const { check } = await startCheck(configId, org);
    const taskIds = [];
    for (const r of await runsOf(check.id)) taskIds.push(await submit(r.id));
    const r1 = await sweepStaleGridTasks(db, { orgIds: [org.orgId], now: FAR() });
    expect(r1.repaired).toBeGreaterThanOrEqual(2);
    const tasks = await db.select().from(gridTasks).where(inArray(gridTasks.id, taskIds));
    expect(tasks.map((x) => x.status)).toEqual(["received", "received"]);
    expect((await runsOf(check.id)).map((r) => r.status)).toEqual(["running", "running"]);
    for (const id of taskIds) expect(await collect(id)).toBe("done");
    expect(await checkOf(check.id)).toMatchObject({ status: "done", resultsMissing: 0 });
  });

  it("a run failed while its provider call is in flight does not end with its task marked submitted", async () => {
    const org = await kit.makeOrg();
    const { configId } = await mkTracker(org, { domain: "h1c.example", keywords: ["alpha service"] });
    const { check } = await startCheck(configId, org);
    const [run] = await runsOf(check.id);
    const inner = fixtureDataForSeoTransport();
    let swept = false;
    const reg = createDriverRegistry({
      dataForSeo: {
        ...inner,
        taskPost: async (items, product) => {
          // The repair runs while the call is out (the worker holds no lock in phase 2).
          swept = true;
          await sweepStaleGridTasks(db, { orgIds: [org.orgId], now: FAR() });
          return inner.taskPost(items, product);
        },
      },
    });
    expect(await processGridRun(db, run!.id, { drivers: reg, pingbackBaseUrl: PINGBACK })).toBe("failed");
    expect(swept).toBe(true);
    const [after] = await db.select().from(gridRuns).where(eq(gridRuns.id, run!.id));
    expect(after).toMatchObject({ status: "failed", error: "stuck: no result" });
    expect((await db.select().from(gridTasks).where(eq(gridTasks.runId, run!.id))).map((x) => x.status)).toEqual(["failed"]);
  });

  it("a run that started a moment ago is left alone however old its check is", async () => {
    const org = await kit.makeOrg();
    const { configId } = await mkTracker(org, { domain: "h1d.example", keywords: ["alpha service"] });
    const { check } = await startCheck(configId, org);
    await db.update(siteRankChecks).set({ createdAt: new Date(Date.now() - 10 * 3_600_000) }).where(eq(siteRankChecks.id, check.id));
    const [run] = await runsOf(check.id);
    await db.update(gridRuns).set({ status: "running", startedAt: new Date() }).where(eq(gridRuns.id, run!.id));
    await db.insert(gridTasks).values({ orgId: org.orgId, runId: run!.id, row: 0, col: 0, tokenHash: "y" });
    await sweepStaleGridTasks(db, { orgIds: [org.orgId] });
    expect((await db.select().from(gridRuns).where(eq(gridRuns.id, run!.id)))[0]!.status).toBe("running");
    expect((await checkOf(check.id)).status).toBe("running");
  });
});

describe("SEO7 H2: the tracker's config id is not handed out", () => {
  it("no output schema and no audit row of the rank actions carries it, and the id is real", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSiteVia(org, "h2.example");
    const saved = await save(org, siteId, { keywords: kws(3) });
    const configId = await cfgIdOf(siteId);
    const started = await kit.run<Checked>(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 });
    await finishCheck(started.checkId);
    await save(org, siteId, { schedule: "weekly" });
    const view = await rankOf(org, siteId);
    for (const out of [saved, started, view]) expect(JSON.stringify(out)).not.toContain(configId);
    for (const a of [seoRankSave, seoRankCheck, seoSitesGet]) expect(JSON.stringify(z.toJSONSchema(a.output as z.ZodType))).not.toMatch(/configId|config_id/);
    const rows = await db.select().from(auditLog).where(eq(auditLog.orgId, org.orgId));
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.filter((r) => JSON.stringify(r).includes(configId))).toEqual([]);
    // Canary: the id exists and would have been found in the tracker's own row.
    expect(JSON.stringify(await db.select().from(gridConfigs).where(eq(gridConfigs.siteId, siteId)))).toContain(configId);
  });
});

describe("SEO7 M1: deleting a workspace that had a site tracker", () => {
  // A workspace made for the test: org.b has client users, which would block the delete for another reason.
  const wsOf = new Map<string, string>();
  const delWs = (org: Org, _ws?: string) => kit.run(org.owner, "workspaces.delete", { workspaceId: wsOf.get(org.orgId)! });
  const siteIn = async (org: Org, domain: string) => {
    if (!wsOf.has(org.orgId)) wsOf.set(org.orgId, (await kit.run<{ workspace: { id: string } }>(org.owner, "workspaces.create", { name: "Delete me" })).workspace.id);
    return (await kit.run<{ siteId: string }>(org.manager, "seo.sites.save", { workspaceId: wsOf.get(org.orgId)!, domain, countryIso: "US" })).siteId;
  };

  it("a settled tracker, and a detached one, go with the workspace", async () => {
    const org = await kit.makeOrg();
    const a = await siteIn(org, "ws-del-a.example");
    await kit.run(org.manager, "seo.rank.save", { siteId: a, keywords: kws(2), maxChargeUsd: 1 });
    const checked = await kit.run<Checked>(org.manager, "seo.rank.check", { siteId: a, maxChargeUsd: 1 });
    await finishCheck(checked.checkId);
    const b = await siteIn(org, "ws-del-b.example");
    await kit.run(org.manager, "seo.rank.save", { siteId: b, keywords: kws(2), maxChargeUsd: 1 });
    await kit.run(org.manager, "seo.sites.remove", { siteId: b }); // detached tracker stays
    expect((await db.select().from(gridConfigs).where(eq(gridConfigs.workspaceId, wsOf.get(org.orgId)!))).length).toBe(2);
    expect(await delWs(org, org.b)).toMatchObject({ deleted: true });
    expect(await db.select().from(gridConfigs).where(eq(gridConfigs.workspaceId, wsOf.get(org.orgId)!))).toHaveLength(0);
  });

  it("a check in flight refuses the delete with a plain message and deletes nothing", async () => {
    const org = await kit.makeOrg();
    const s = await siteIn(org, "ws-del-c.example");
    await kit.run(org.manager, "seo.rank.save", { siteId: s, keywords: kws(2), maxChargeUsd: 1 });
    await kit.run(org.manager, "seo.rank.check", { siteId: s, maxChargeUsd: 1 });
    const e = await delWs(org, org.b).catch((x: Error) => x);
    expect((e as Error).message).toContain("rank check");
    expect((e as Error).message).toContain("Try again in a few minutes");
    expect(await codeOf(Promise.reject(e))).toBe("CONFLICT");
    expect((await db.select().from(gridConfigs).where(eq(gridConfigs.workspaceId, wsOf.get(org.orgId)!))).length).toBe(1);
  });

  it("a workspace with only K4 trackers behaves as before", async () => {
    const org = await kit.makeOrg();
    wsOf.set(org.orgId, (await kit.run<{ workspace: { id: string } }>(org.owner, "workspaces.create", { name: "K4 only" })).workspace.id);
    await db.insert(gridConfigs).values({ orgId: org.orgId, workspaceId: wsOf.get(org.orgId)!, kind: "quick_scan", keywords: ["x"], gridSize: 3, radiusM: 1000, centerLat: 1, centerLng: 2, targetName: "t", driverId: "dataforseo_standard", createdBy: org.manager.userId });
    // The K4 config still blocks the delete through its foreign key, as on main (the message names what to remove).
    const e = await delWs(org, org.b).catch((x: Error) => x);
    expect(await codeOf(Promise.reject(e))).toBe("CONFLICT");
    expect((e as Error).message).toContain("people, posts, reports or templates");
    expect((await db.select().from(gridConfigs).where(eq(gridConfigs.workspaceId, wsOf.get(org.orgId)!))).length).toBe(1);
  });
});

describe("SEO7 M3: statements per check do not grow with the keywords", () => {
  const counting = (n: { v: number }) => drizzle(sql, { schema, logger: { logQuery: () => void n.v++ } }) as unknown as Db;
  async function measure(count: number) {
    const n = { v: 0 };
    const cdb = counting(n);
    const ckit = makeKit(cdb, new MockGoogleClient());
    const org = await ckit.makeOrg();
    const { siteId } = await ckit.run<{ siteId: string }>(org.manager, "seo.sites.save", { workspaceId: org.a, domain: `m3-${count}.example`, countryIso: "US" });
    await ckit.run(org.manager, "seo.rank.save", { siteId, keywords: kws(count), maxChargeUsd: 1 });
    n.v = 0;
    const started = await ckit.run<Checked>(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 });
    const check = n.v;
    const runs = await runsOf(started.checkId);
    for (const r of runs.slice(0, -1)) await collect(await submit(r.id));
    const lastTask = await submit(runs[runs.length - 1]!.id);
    n.v = 0;
    expect(await processGridCollect(cdb, lastTask, { drivers: fixtureReg })).toBe("done");
    const settle = n.v;
    expect((await checkOf(started.checkId)).status).toBe("done");
    // The settle writes exactly one audit row for the check, and none of its 5 or 50 runs wrote one.
    expect((await ckit.auditRows(org.orgId, "seo.rank.check_settled")).filter((a) => (a.after as { checkId?: string }).checkId === started.checkId)).toHaveLength(1);
    expect(await ckit.auditRows(org.orgId, "geogrid.run_finished")).toHaveLength(0);
    // Removal with a whole new check queued.
    await ckit.run(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 });
    n.v = 0;
    await ckit.run(org.manager, "seo.rank.save", { siteId, removeTracker: true });
    const removal = n.v;
    await ckit.deactivateAll();
    return { check, settle, removal };
  }
  it("5 and 50 keywords run the same number of statements for a check, the last settle and a removal", async () => {
    const small = await measure(5);
    const big = await measure(50);
    console.log(`[seo7 statements] 5 keywords: ${JSON.stringify(small)}; 50 keywords: ${JSON.stringify(big)}`);
    expect(small.check).toBeGreaterThan(0);
    expect(big).toEqual(small);
  });
});

describe("SEO7 L2/L3/L4/L7 and detached trackers", () => {
  it("L2. keywords and city cannot change while a check runs; pause, schedule and removal can", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSiteVia(org, "l2.example");
    await save(org, siteId, { keywords: kws(3) });
    await kit.run(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 });
    for (const change of [{ keywords: ["other one"] }, { add: ["extra one"] }, { remove: ["service number 1"] }, { city: CITY }, { city: null }]) {
      const e = await kit.run(org.manager, "seo.rank.save", { siteId, maxChargeUsd: 100, ...change }).catch((x: Error) => x);
      expect((e as Error).message, JSON.stringify(change)).toContain("A rank check is running");
    }
    expect(await save(org, siteId, { schedule: "weekly" })).toMatchObject({ schedule: "weekly" });
    expect(await kit.run<Saved>(org.manager, "seo.rank.save", { siteId, active: false })).toMatchObject({ active: false });
    expect(await kit.run<Saved>(org.manager, "seo.rank.save", { siteId, removeTracker: true })).toMatchObject({ removed: true });
  });

  it("L3. pausing cancels the queued searches at $0 and lets the running one settle", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSiteVia(org, "l3.example");
    await save(org, siteId, { keywords: kws(4) });
    const started = await kit.run<Checked>(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 });
    const runs = await runsOf(started.checkId);
    const taskId = await submit(runs[0]!.id);
    await kit.run(org.manager, "seo.rank.save", { siteId, active: false });
    const after = await runsOf(started.checkId);
    expect(after.filter((r) => r.status === "failed" && r.error === "cancelled: tracker paused")).toHaveLength(3);
    expect(after.filter((r) => r.status === "running")).toHaveLength(1);
    expect(await db.select().from(gridTasks).where(inArray(gridTasks.runId, after.map((r) => r.id)))).toHaveLength(1);
    expect((await checkOf(started.checkId)).status).toBe("running");
    expect(await collect(taskId)).toBe("done");
    expect(await checkOf(started.checkId)).toMatchObject({ status: "done", resultsMissing: 3 });
  });

  it("L4. the scheduler records a period skipped because the previous check still runs, with no runs", async () => {
    const org = await kit.makeOrg();
    const { configId } = await mkTracker(org, { domain: "l4.example", keywords: ["alpha service", "beta service"] });
    const now = new Date();
    expect(await enqueueDueSiteRankChecks(db, { drivers: fixtureReg, orgIds: [org.orgId], now, alert: noAlert })).toMatchObject({ enqueued: 1 });
    // Same period: nothing more.
    expect(await enqueueDueSiteRankChecks(db, { drivers: fixtureReg, orgIds: [org.orgId], now, alert: noAlert })).toMatchObject({ checked: 1, enqueued: 0, skipped: 0 });
    const next = new Date(now.getTime() + 25 * 3_600_000);
    expect(await enqueueDueSiteRankChecks(db, { drivers: fixtureReg, orgIds: [org.orgId], now: next, alert: noAlert })).toMatchObject({ enqueued: 0, skipped: 1 });
    const checks = await checksOf(configId);
    expect(checks.map((c) => [c.status, c.skipReason]).sort()).toEqual([["running", null], ["skipped", "previous_running"]]);
    expect(await runsOfConfig(configId)).toHaveLength(2);
  });

  it("L7. a list import adds the valid keywords and reports the others with the reason", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSiteVia(org, "l7.example");
    const [list] = await db.insert(seoKeywordLists).values({ orgId: org.orgId, workspaceId: org.a, name: "mixed", countryIso: "US", languageCode: "en" }).returning({ id: seoKeywordLists.id });
    await db.insert(seoSavedKeywords).values(["good one", "site:rival.example bad", "x".repeat(81), "good two"].map((keyword) => ({ orgId: org.orgId, workspaceId: org.a, listId: list!.id, keyword })));
    const out = await save(org, siteId, { fromListId: list!.id });
    expect(out).toMatchObject({ keywordCount: 2, added: 2, skippedCount: 2 });
    expect(out.skipped.map((s) => s.reason).sort()).toEqual(["operator", "too_long"]);
  });

  it("T5. a detached tracker is never scheduled or checked, and two detached trackers in a workspace are fine", async () => {
    const org = await kit.makeOrg();
    const ids: string[] = [];
    for (const d of ["t5a.example", "t5b.example"]) {
      const siteId = await mkSiteVia(org, d);
      await save(org, siteId, { keywords: kws(2) });
      ids.push(await cfgIdOf(siteId));
      await kit.run(org.manager, "seo.sites.remove", { siteId });
      expect(await codeOf(kit.run(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 }))).toBe("NOT_FOUND");
    }
    const rows = await db.select().from(gridConfigs).where(inArray(gridConfigs.id, ids));
    expect(rows.map((r) => [r.siteId, r.active])).toEqual([[null, false], [null, false]]);
    expect(await enqueueDueSiteRankChecks(db, { drivers: fixtureReg, orgIds: [org.orgId], alert: noAlert })).toMatchObject({ checked: 0 });
    // The same website can get a new tracker afterwards.
    const again = await mkSiteVia(org, "t5a.example");
    expect(await save(org, again, { keywords: kws(2) })).toMatchObject({ keywordCount: 2 });
  });

  it("T3. queueReady is true only for a queue that exists (real function, a queue name of this test only)", async () => {
    const name = `seo7-test-queue-${Math.random().toString(36).slice(2, 10)}`;
    expect(await queueReady(db, name)).toBe(false);
    await boss.createQueue(name);
    try {
      expect(await queueReady(db, name)).toBe(true);
    } finally {
      await boss.deleteQueue(name);
    }
    expect(await queueReady(db, name)).toBe(false);
  });
});

describe("SEO7 fix pass 2: audit rows, the workspace race and the received-task limit", () => {
  it("2. no audit row of a full, a paused or a removed check holds a run id or the config id; a K4 run keeps its own row", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSiteVia(org, "audit2.example");
    await save(org, siteId, { keywords: kws(4) });
    const configId = await cfgIdOf(siteId);
    const ids: string[] = [configId];
    // 1: a full check
    const full = await kit.run<Checked>(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 });
    ids.push(...(await runsOf(full.checkId)).map((r) => r.id));
    await finishCheck(full.checkId);
    // 2: a paused check (one search running, three queued)
    const paused = await kit.run<Checked>(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 });
    const pausedRuns = await runsOf(paused.checkId);
    ids.push(...pausedRuns.map((r) => r.id));
    const t1 = await submit(pausedRuns[0]!.id);
    await kit.run(org.manager, "seo.rank.save", { siteId, active: false });
    await collect(t1);
    await save(org, siteId, { active: true });
    // 3: a removed tracker
    const removed = await kit.run<Checked>(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 });
    ids.push(...(await runsOf(removed.checkId)).map((r) => r.id));
    await kit.run(org.manager, "seo.rank.save", { siteId, removeTracker: true });
    // K4 control run in the same org: its run id IS in its own audit row.
    const loc = await org.mkLoc(org.a);
    const [k4] = await db.insert(gridConfigs).values({ orgId: org.orgId, workspaceId: org.a, kind: "keyword_rank", locationId: loc.row.id, keywords: ["control one"], gridSize: 1, radiusM: 200, centerLat: 1, centerLng: 2, targetName: "c", targetDomain: "c.example", driverId: "dataforseo_serp", createdBy: org.manager.userId }).returning();
    const [k4run] = await db.transaction((tx) => requestGridRuns(tx, { config: k4!, requestedBy: null, audit: workerAudit(tx, org.orgId), drivers: fixtureReg }));
    await collect(await submit(k4run!.runId));
    const rows = JSON.stringify(await db.select().from(auditLog).where(eq(auditLog.orgId, org.orgId)));
    expect(ids.length).toBe(1 + 4 * 3);
    for (const id of ids) expect(rows.includes(id), id).toBe(false);
    expect(rows).toContain(k4run!.runId);
    for (const c of [full.checkId, paused.checkId, removed.checkId]) {
      const settled = (await kit.auditRows(org.orgId, "seo.rank.check_settled")).filter((a) => (a.after as { checkId?: string }).checkId === c);
      expect(settled, c).toHaveLength(1);
      expect(settled[0]!.entityId).toBe(siteId);
    }
    expect((await kit.auditRows(org.orgId, "geogrid.run_finished")).map((a) => a.entityId)).toEqual([k4run!.runId]);
  });

  it("3b. a check that finds the workspace already deleted is answered not found and writes nothing", async () => {
    const org = await kit.makeOrg();
    const wsId = (await kit.run<{ workspace: { id: string } }>(org.owner, "workspaces.create", { name: "Gone" })).workspace.id;
    const { siteId } = await kit.run<{ siteId: string }>(org.manager, "seo.sites.save", { workspaceId: wsId, domain: "gone.example", countryIso: "US" });
    await kit.run(org.manager, "seo.rank.save", { siteId, keywords: kws(3), maxChargeUsd: 1 });
    await kit.run(org.owner, "workspaces.delete", { workspaceId: wsId });
    expect(await codeOf(kit.run(org.manager, "seo.rank.check", { siteId, maxChargeUsd: 1 }))).toBe("NOT_FOUND");
    expect(await codeOf(kit.run(org.manager, "seo.rank.save", { siteId, keywords: kws(3), maxChargeUsd: 1 }))).toBe("NOT_FOUND");
    expect(await runsOfOrg(org.orgId)).toHaveLength(0);
    expect(await db.select().from(siteRankChecks).where(eq(siteRankChecks.orgId, org.orgId))).toHaveLength(0);
  });

  it("2. the foreign-key catch answers not found only for the site key", async () => {
    const fk = (name: string) => ({ cause: { code: "23503", constraint_name: name } });
    expect(isSiteGoneError(fk("grid_configs_site_id_seo_sites_id_fk"))).toBe(true);
    // A workspace key counts (a deleted workspace takes its sites with it); organization and created_by keys do not.
    expect(isSiteGoneError(fk("grid_configs_workspace_id_workspaces_id_fk"))).toBe(true);
    for (const other of ["grid_configs_org_id_organizations_id_fk", "grid_configs_created_by_users_id_fk"]) expect(isSiteGoneError(fk(other)), other).toBe(false);
    expect(isSiteGoneError({ cause: { code: "23505", constraint_name: "grid_configs_site_id_seo_sites_id_fk" } })).toBe(false);
    expect(isSiteGoneError(new Error("boom"))).toBe(false);
  });

  it("2. a site removed between the site lookup and the insert is answered not found (the real sequence, with the save held at its own lock)", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSiteVia(org, "fkrace.example");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const hasLock = new Promise<void>((r) => (locked = r));
    // Hold the advisory lock seo.rank.save takes right after it has read the site, so the save is parked between lookup and insert.
    const holder = db.transaction(async (tx) => {
      await tx.execute(dsql`select pg_advisory_xact_lock(hashtext('seo.rank:' || ${siteId}))`);
      locked();
      await gate;
    });
    await hasLock;
    let outcome: unknown = "pending";
    const saving = kit.run(org.manager, "seo.rank.save", { siteId, keywords: kws(2), maxChargeUsd: 1 }).then(
      () => (outcome = "saved"),
      (e: Error) => (outcome = e),
    );
    try {
      await new Promise((r) => setTimeout(r, 600));
      expect(outcome).toBe("pending");
      await db.delete(seoSites).where(eq(seoSites.id, siteId));
    } finally {
      release(); // never leave the lock holder open, even when an assertion above throws
      await holder;
    }
    await saving;
    expect(await codeOf(Promise.reject(outcome))).toBe("NOT_FOUND");
    expect((outcome as Error).message).toBe("Site not found");
    expect(await db.select().from(gridConfigs).where(eq(gridConfigs.orgId, org.orgId))).toHaveLength(0);
  });

  it("3. three repair passes within the hour queue the collect of a received task once", async () => {
    const org = await kit.makeOrg();
    const { configId } = await mkTracker(org, { domain: "once3.example", keywords: ["alpha service"] });
    const { check } = await startCheck(configId, org);
    const [run] = await runsOf(check.id);
    const taskId = await submit(run!.id); // the normal path queued one collect
    await db.update(gridTasks).set({ receivedAt: new Date(Date.now() - 30 * 60_000) }).where(eq(gridTasks.id, taskId));
    const jobs = async () => Number((await db.execute(dsql`select count(*)::int as n from pgboss.job where name = ${GRID_COLLECT_QUEUE} and data->>'taskId' = ${taskId}`) as unknown as { n: number }[])[0]!.n);
    expect(await jobs()).toBe(1);
    const passes = [];
    for (let i = 0; i < 3; i++) passes.push((await sweepStaleGridTasks(db, { orgIds: [org.orgId] })).repaired);
    expect(passes).toEqual([1, 0, 0]);
    expect(await jobs()).toBe(2);
  });

  it("3c. one repair pass over two received tasks, the first already re-queued this hour: only the second is re-queued, nothing aborts", async () => {
    const org = await kit.makeOrg();
    const { configId } = await mkTracker(org, { domain: "once3c.example", keywords: ["alpha service", "beta service"] });
    const { check } = await startCheck(configId, org);
    const [a, b] = await runsOf(check.id);
    const ta = await submit(a!.id);
    const tb = await submit(b!.id);
    await db.update(gridTasks).set({ receivedAt: new Date(Date.now() - 30 * 60_000) }).where(inArray(gridTasks.id, [ta, tb]));
    const jobs = async (id: string) => Number((await db.execute(dsql`select count(*)::int as n from pgboss.job where name = ${GRID_COLLECT_QUEUE} and data->>'taskId' = ${id}`) as unknown as { n: number }[])[0]!.n);
    // The first task's collect was already re-queued within this hour: take its throttle slot the way the repair does.
    await db.transaction((tx) => enqueueJobOnce(tx, GRID_COLLECT_QUEUE, { taskId: ta }, { key: `repair:${ta}`, seconds: 3600 }));
    const before = { a: await jobs(ta), b: await jobs(tb) };
    const pass = await sweepStaleGridTasks(db, { orgIds: [org.orgId] });
    expect(pass.repaired).toBe(1);
    expect(await jobs(ta)).toBe(before.a);
    expect(await jobs(tb)).toBe(before.b + 1);
  });

  it("4. a received task is re-queued before 24 hours and given up on after, and the check settles", async () => {
    const org = await kit.makeOrg();
    const { configId } = await mkTracker(org, { domain: "limit4.example", keywords: ["alpha service", "beta service"] });
    const { check } = await startCheck(configId, org);
    const [a, b] = await runsOf(check.id);
    const ta = await submit(a!.id);
    const tb = await submit(b!.id);
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);
    await db.update(gridTasks).set({ receivedAt: hoursAgo(23) }).where(eq(gridTasks.id, ta));
    await db.update(gridTasks).set({ receivedAt: hoursAgo(25) }).where(eq(gridTasks.id, tb));
    const swept = await sweepStaleGridTasks(db, { orgIds: [org.orgId] });
    expect(swept.repaired).toBe(2);
    const tasks = await db.select().from(gridTasks).where(inArray(gridTasks.id, [ta, tb]));
    expect(tasks.find((x) => x.id === ta)).toMatchObject({ status: "received" });
    expect(tasks.find((x) => x.id === ta)!.receivedAt!.getTime()).toBeLessThan(hoursAgo(22).getTime()); // re-queue does not reset the age
    expect(tasks.find((x) => x.id === tb)).toMatchObject({ status: "failed" });
    expect((await db.select().from(gridRuns).where(eq(gridRuns.id, b!.id)))[0]).toMatchObject({ status: "failed" });
    expect(await collect(ta)).toBe("done");
    expect(await checkOf(check.id)).toMatchObject({ status: "done", resultsMissing: 1 });
  });
});
