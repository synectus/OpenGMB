import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { createDb, gridConfigs, gridPoints, gridRuns, gridTasks } from "@opengmb/db";
import { setSharedMockGoogleClient } from "./google/factory";
import { MockGoogleClient } from "./google/mock-client";
import { GEOGRID_DEFAULTS, taskPriceUsd } from "./config/geogrid";
import { usageByMonth } from "./geogrid/byo";
import { roundUpUsd } from "./geogrid/cost";
import { createDriverRegistry, fixtureDataForSeoTransport } from "./geogrid/drivers";
import { enqueueDueGridRuns, GRID_COLLECT_QUEUE, GRID_RUN_QUEUE, markReceivedAndCollect, processGridCollect, processGridRun, requestGridRuns } from "./geogrid/run";
import { codeOf, makeKit, type Org } from "./testkit";

// K4: keyword rank tracking on the K1 machinery, with fixture data (no network, no cost).
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
const mock = new MockGoogleClient();
const kit = makeKit(db, mock);
const boss = new PgBoss(url);
beforeAll(async () => {
  // A live-source run draws on the shared platform daily cap. This file does not test the cap, and in a parallel full
  // run other files leave large fill rows for today, so lift it.
  vi.stubEnv("DFS_PLATFORM_DAILY_CAP_USD", "1000000000");
  setSharedMockGoogleClient(mock);
  await boss.start();
  await boss.createQueue(GRID_RUN_QUEUE);
  await boss.createQueue(GRID_COLLECT_QUEUE);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await boss.stop();
  setSharedMockGoogleClient(null);
  await kit.deactivateAll();
  await sql.end();
});

const fixtureReg = createDriverRegistry();
const liveReg = createDriverRegistry({ source: () => "live", liveDataForSeo: () => fixtureDataForSeoTransport() });
const PINGBACK = "https://worker.test";
const CENTRE = { centerLat: 29.4241, centerLng: -98.4936 };

type Listed = {
  trackers: {
    configId: string;
    keywords: {
      keyword: string;
      favorite: boolean;
      latest: { date: string; localPackRank: number | null; organicRank: number | null; organicUrl: string | null; dataSource: string } | null;
      previous: unknown;
      history: { date: string }[];
    }[];
  }[];
};

/** Request, submit and collect every keyword of a config with the fixture source; returns the finished run ids. */
async function runAll(configId: string, reg = fixtureReg): Promise<string[]> {
  const [config] = await db.select().from(gridConfigs).where(eq(gridConfigs.id, configId));
  const runs = await db.transaction((tx) =>
    requestGridRuns(tx, { config: config!, requestedBy: null, audit: async () => {}, drivers: reg }),
  );
  for (const r of runs) {
    expect(await processGridRun(db, r.runId, { drivers: reg, pingbackBaseUrl: PINGBACK })).toBe("running");
    const tasks = await db.select().from(gridTasks).where(eq(gridTasks.runId, r.runId));
    expect(tasks).toHaveLength(1);
    // The sweeper path: same as a pingback arriving.
    await db.transaction((tx) => markReceivedAndCollect(tx, tasks[0]!.id));
    expect(await processGridCollect(db, tasks[0]!.id, { drivers: reg })).toBe("done");
  }
  return runs.map((r) => r.runId);
}

async function trackedOrg(): Promise<{ org: Org; locationId: string; configId: string }> {
  const org = await kit.makeOrg();
  const loc = await org.mkLoc(org.a);
  const out = await kit.run<{ configId: string; trackerCreated: boolean; keywordAdded: boolean }>(
    org.manager,
    "rankings.track",
    { locationId: loc.row.id, keyword: "emergency dentist", targetDomain: "https://www.Acme-Dental.example/contact", ...CENTRE },
  );
  expect(out).toMatchObject({ trackerCreated: true, keywordAdded: true });
  return { org, locationId: loc.row.id, configId: out.configId };
}

describe("K4: tracking a keyword", () => {
  it("creates the location's tracker once, adds keywords to it, and ignores a repeat", async () => {
    const { org, locationId, configId } = await trackedOrg();
    const [config] = await db.select().from(gridConfigs).where(eq(gridConfigs.id, configId));
    expect(config).toMatchObject({
      kind: "keyword_rank",
      driverId: "dataforseo_serp",
      gridSize: 1,
      schedule: "daily",
      targetDomain: "acme-dental.example",
      locationId,
    });
    const again = await kit.run<{ configId: string; trackerCreated: boolean; keywordAdded: boolean }>(
      org.manager,
      "rankings.track",
      { locationId, keyword: "Emergency Dentist" },
    );
    expect(again).toEqual({ configId, keyword: "Emergency Dentist", trackerCreated: false, keywordAdded: false });
    const more = await kit.run<{ configId: string; trackerCreated: boolean; keywordAdded: boolean }>(
      org.manager,
      "rankings.track",
      { locationId, keyword: "teeth whitening" },
    );
    expect(more).toMatchObject({ configId, trackerCreated: false, keywordAdded: true });
    const [after] = await db.select().from(gridConfigs).where(eq(gridConfigs.id, configId));
    expect(after!.keywords).toEqual(["emergency dentist", "teeth whitening"]);
    expect(await kit.auditRows(org.orgId, "rankings.tracker_created")).toHaveLength(1);
  });

  it("needs coordinates the first time, and is for people who manage trackers", async () => {
    const org = await kit.makeOrg();
    const loc = await org.mkLoc(org.a);
    expect(await codeOf(kit.run(org.manager, "rankings.track", { locationId: loc.row.id, keyword: "dentist" }))).toBe("INVALID_INPUT");
    expect(await codeOf(kit.run(org.viewerA, "rankings.track", { locationId: loc.row.id, keyword: "dentist", ...CENTRE }))).toBe("FORBIDDEN");
  });

  it("keeps keyword trackers out of the geo-grid list and refuses geo-grid edits to them", async () => {
    const { org, configId } = await trackedOrg();
    const listed = await kit.run<{ configs: { id: string }[] }>(org.manager, "geogrid.configs.list", {});
    expect(listed.configs.map((c) => c.id)).not.toContain(configId);
    expect(await codeOf(kit.run(org.manager, "geogrid.configs.update", { id: configId, active: false }))).toBe("INVALID_INPUT");
  });
});

describe("K4: daily positions", () => {
  it("a fixture run stores the local pack and organic positions and the list shows them", async () => {
    const { org, configId } = await trackedOrg();
    await kit.run(org.manager, "rankings.track", { locationId: (await db.select().from(gridConfigs).where(eq(gridConfigs.id, configId)))[0]!.locationId!, keyword: "zzz no such thing" });
    const runIds = await runAll(configId);
    expect(runIds).toHaveLength(2);
    // A fixture run is free and labelled as sample data.
    const runs = await db.select().from(gridRuns).where(eq(gridRuns.configId, configId));
    expect(runs.every((r) => r.dataSource === "fixture" && Number(r.costEstimateUsd) === 0 && r.status === "done")).toBe(true);
    const points = await db.select().from(gridPoints).where(eq(gridPoints.orgId, org.orgId));
    expect(points).toHaveLength(2);

    const listed = await kit.run<Listed>(org.manager, "rankings.list", {});
    const t = listed.trackers.find((x) => x.configId === configId)!;
    const hit = t.keywords.find((k) => k.keyword === "emergency dentist")!;
    expect(hit.latest).toMatchObject({ dataSource: "fixture" });
    expect(hit.latest!.localPackRank).toBeGreaterThanOrEqual(1);
    expect(hit.latest!.localPackRank).toBeLessThanOrEqual(3);
    expect(hit.latest!.organicRank).toBeGreaterThanOrEqual(1);
    expect(hit.latest!.organicUrl).toMatch(/^https:\/\/acme-dental\.example\//);
    const miss = t.keywords.find((k) => k.keyword === "zzz no such thing")!;
    expect(miss.latest).toMatchObject({ localPackRank: null, organicRank: null });
  });

  it("keeps one reading per day, oldest first, with the previous one alongside", async () => {
    const { org, configId } = await trackedOrg();
    const [first] = await runAll(configId);
    // Yesterday's check, then today's.
    await db.update(gridRuns).set({ createdAt: new Date(Date.now() - 86_400_000) }).where(eq(gridRuns.id, first!));
    await runAll(configId);
    await runAll(configId); // a second check today replaces the first of the day
    const listed = await kit.run<Listed>(org.manager, "rankings.list", {});
    const k = listed.trackers.find((x) => x.configId === configId)!.keywords[0]!;
    expect(k.history).toHaveLength(2);
    expect(k.history[0]!.date < k.history[1]!.date).toBe(true);
    expect(k.previous).toEqual(k.history[0]);
    expect(k.latest).toEqual(k.history[1]);
    const short = await kit.run<Listed>(org.manager, "rankings.list", { days: 1 });
    expect(short.trackers.find((x) => x.configId === configId)!.keywords[0]!.history).toHaveLength(1);
  });

  it("the daily schedule queues a check for every keyword, once per day", async () => {
    const { org, configId } = await trackedOrg();
    await kit.run(org.manager, "rankings.track", { locationId: (await db.select().from(gridConfigs).where(eq(gridConfigs.id, configId)))[0]!.locationId!, keyword: "dental implants" });
    const now = new Date();
    const first = await enqueueDueGridRuns(db, { drivers: fixtureReg, now, orgIds: [org.orgId] });
    expect(first).toMatchObject({ enqueued: 1, skippedBudget: 0 });
    expect(await db.select().from(gridRuns).where(eq(gridRuns.configId, configId))).toHaveLength(2);
    const second = await enqueueDueGridRuns(db, { drivers: fixtureReg, now: new Date(now.getTime() + 3_600_000), orgIds: [org.orgId] });
    expect(second.enqueued).toBe(0);
  });

  it("FX3: each collected organic task writes exactly one log line, with counts only", async () => {
    const { configId } = await trackedOrg();
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((m: unknown) => void lines.push(String(m)));
    let runIds: string[];
    try {
      runIds = await runAll(configId);
    } finally {
      spy.mockRestore();
    }
    const organic = lines.filter((l) => l.includes("organic_collected"));
    expect(organic).toHaveLength(runIds.length);
    for (const l of organic) {
      expect(l).toMatch(/^\[geogrid\] run [0-9a-f-]{36} organic_collected items=\d+ wrapped=1 no_domain=0 google_domain=0 goto_asked=1 goto_resolved=1 target_found=(true|false) from_web=0$/);
      expect(l).not.toMatch(/dentist|acme/i);
    }
  });

  it("FX3: a past month keeps the provider cost each run stored; the config change does not rewrite history", async () => {
    const { org, configId } = await trackedOrg();
    const old = new Date("2026-09-15T10:00:00Z");
    const mk = async (createdAt: Date, extra: { providerEstimateUsd: string; providerCostUsd?: string }) => {
      const [run] = await db.insert(gridRuns).values({ orgId: org.orgId, configId, keyword: "k", driverId: "dataforseo_serp", status: "done", speed: "standard", dataSource: "live", costEstimateUsd: "0.0016", costChargedUsd: "0.0016", createdAt, ...extra }).returning();
      await db.insert(gridTasks).values({ orgId: org.orgId, runId: run!.id, row: 0, col: 0, taskRef: `t-${run!.id}`, tokenHash: `h-${run!.id}`, status: "done" });
    };
    await mk(old, { providerEstimateUsd: "0.0012" }); // stored before FX3: two pages
    await mk(new Date("2026-10-15T10:00:00Z"), { providerEstimateUsd: "0.0012", providerCostUsd: "0.0010" }); // the provider reported less
    await mk(new Date("2026-11-21T10:00:00Z"), { providerEstimateUsd: "0.0018" }); // after FX3: three pages
    const months = await usageByMonth(db, org.orgId, new Date("2026-09-01T00:00:00Z"), new Date("2026-12-01T00:00:00Z"));
    expect(months.map((m) => [m.month, m.resold.costAtDataforseoUsd, m.resold.tasks])).toEqual([["2026-09", 0.0012, 1], ["2026-10", 0.001, 1], ["2026-11", 0.0018, 1]]);
    expect(taskPriceUsd("dataforseo_serp", "standard")).toBeCloseTo(0.0018, 8); // today's config would have said 0.0018 for the first two
  });

  it("a live-source run is priced as one Google search at cost plus the markup", async () => {
    const { configId } = await trackedOrg();
    const [config] = await db.select().from(gridConfigs).where(eq(gridConfigs.id, configId));
    const runs = await db.transaction((tx) =>
      requestGridRuns(tx, { config: config!, requestedBy: null, audit: async () => {}, drivers: liveReg }),
    );
    const [run] = await db.select().from(gridRuns).where(eq(gridRuns.id, runs[0]!.runId));
    // FX3: 2 result pages + 1 page for resolve_poisoned_results = 3 SERP pages x $0.0006 from DataForSEO; x 1.28 rounded up to 4 decimals. The numbers come from the config.
    const provider = taskPriceUsd("dataforseo_serp", "standard");
    expect(Number(run!.providerEstimateUsd)).toBeCloseTo(provider, 6);
    expect(provider).toBeCloseTo(0.0018, 6);
    expect(Number(run!.costEstimateUsd)).toBeCloseTo(roundUpUsd(provider * 1.28), 6);
    expect(Number(run!.costEstimateUsd)).toBeCloseTo(0.0024, 6);
    expect(run).toMatchObject({ dataSource: "live", driverId: "dataforseo_serp" });
  });

  it.each(["standard", "fast"] as const)("FX3 money, %s: the estimate, the price shown, the reservation and the charge of one keyword check agree with the config", async (speed) => {
    const { org, configId } = await trackedOrg();
    const [config] = await db.select().from(gridConfigs).where(eq(gridConfigs.id, configId));
    const provider = taskPriceUsd("dataforseo_serp", speed);
    const price = roundUpUsd(provider * (1 + GEOGRID_DEFAULTS.markupPercent / 100));
    expect(provider).toBeCloseTo(speed === "fast" ? 0.0036 : 0.0018, 8); // 3 SERP pages x $0.0012 or $0.0006
    // estimate: the driver
    expect(createDriverRegistry()("dataforseo_serp", { speed }).estimateCost(1, 1)).toBeCloseTo(provider, 8);
    // price shown: geogrid.preview
    const shown = (await kit.run(org.manager, "geogrid.preview", { driverId: "dataforseo_serp", gridSize: 1, keywordCount: 1, speed })) as { perTaskUsd: number; estimateUsd: number };
    expect(shown.perTaskUsd).toBeCloseTo(provider, 8);
    expect(shown.estimateUsd).toBeCloseTo(price, 8);
    // reservation: the run row
    const runs = await db.transaction((tx) => requestGridRuns(tx, { config: config!, requestedBy: null, audit: async () => {}, drivers: liveReg, speed }));
    const [run] = await db.select().from(gridRuns).where(eq(gridRuns.id, runs[0]!.runId));
    expect(Number(run!.providerEstimateUsd)).toBeCloseTo(provider, 6);
    expect(Number(run!.costEstimateUsd)).toBeCloseTo(price, 6);
    expect(runs[0]!.costEstimateUsd).toBeCloseTo(price, 8);
    // charge: a finished run is charged its estimate
    expect(await processGridRun(db, run!.id, { drivers: liveReg, pingbackBaseUrl: PINGBACK })).toBe("running");
    const [task] = await db.select().from(gridTasks).where(eq(gridTasks.runId, run!.id));
    await db.transaction((tx) => markReceivedAndCollect(tx, task!.id));
    expect(await processGridCollect(db, task!.id, { drivers: liveReg })).toBe("done");
    const [done] = await db.select().from(gridRuns).where(eq(gridRuns.id, run!.id));
    expect(Number(done!.costChargedUsd)).toBeCloseTo(price, 6);
  });
});

describe("K4: favourites and removal", () => {
  it("stars a keyword (listed first) and removes keywords; the last removal deletes the tracker", async () => {
    const { org, locationId, configId } = await trackedOrg();
    await kit.run(org.manager, "rankings.track", { locationId, keyword: "teeth whitening" });
    await kit.run(org.manager, "rankings.setFavorite", { configId, keyword: "Teeth Whitening", favorite: true });
    let listed = await kit.run<Listed>(org.manager, "rankings.list", { locationId });
    expect(listed.trackers[0]!.keywords.map((k) => [k.keyword, k.favorite])).toEqual([
      ["teeth whitening", true],
      ["emergency dentist", false],
    ]);
    expect(await codeOf(kit.run(org.manager, "rankings.setFavorite", { configId, keyword: "nope", favorite: true }))).toBe("INVALID_INPUT");

    await kit.run(org.manager, "rankings.untrack", { configId, keyword: "teeth whitening" });
    const [kept] = await db.select().from(gridConfigs).where(eq(gridConfigs.id, configId));
    expect(kept).toMatchObject({ keywords: ["emergency dentist"], favoriteKeywords: [] });
    await kit.run(org.manager, "rankings.untrack", { configId, keyword: "emergency dentist" });
    expect(await db.select().from(gridConfigs).where(and(eq(gridConfigs.id, configId)))).toHaveLength(0);
    listed = await kit.run<Listed>(org.manager, "rankings.list", { locationId });
    expect(listed.trackers).toHaveLength(0);
  });

  it("clients can read positions but not change what is tracked", async () => {
    const { org, configId } = await trackedOrg();
    expect((await kit.run<Listed>(org.viewerA, "rankings.list", {})).trackers.length).toBeGreaterThanOrEqual(0);
    expect(await codeOf(kit.run(org.viewerA, "rankings.untrack", { configId, keyword: "emergency dentist" }))).toBe("FORBIDDEN");
  });
});
