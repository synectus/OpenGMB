import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { createDb, dfsGeoLocations, seoKeywordLists, seoKeywordResearchRuns, seoRuns, seoSavedKeywords } from "@opengmb/db";
import type { Actor } from "./actor";
import { SEO_LISTS } from "./config/seo";
import { executeToolCall } from "./executor";
import { MockGoogleClient } from "./google/mock-client";
import { SEO_KEYWORDS_QUEUE, runKeywordResearch } from "./seo/keywords/run";
import { SEO_RUNS_QUEUE, runSeoJob } from "./seo/runs/run";
import { codeOf, makeKit } from "./testkit";

// SEO2: keyword lists: save from a research run (free), remove, and the paid refresh. No live calls.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
const kit = makeKit(db, new MockGoogleClient());
const boss = new PgBoss(url);
beforeAll(async () => {
  await boss.start();
  await boss.createQueue(SEO_KEYWORDS_QUEUE);
  await boss.createQueue(SEO_RUNS_QUEUE);
  await db.insert(dfsGeoLocations).values({ countryIso: "US", locationCode: 1026201, locationName: CITY, locationType: "City", fetchedAt: new Date() }).onConflictDoNothing();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await boss.stop();
  await kit.deactivateAll();
  await sql.end();
});

const CITY = "Austin,Texas,United States";
type Got = {
  lists: { id: string; name: string; keywordCount: number }[];
  list: { id: string; name: string; countryIso: string; city: string | null } | null;
  keywords: { keyword: string; metrics: { searchVolume: number | null; localVolume?: number | null } | null; metricsAt: string | null }[];
  refresh: { chargedUsd: number; providerUsd: number; cached: boolean; source: string } | null;
  activeRun: { id: string; status: string } | null;
};
type Saved = { listId: string; added: number; total: number };
type Started = { runId: string; status: string; cached: boolean; chargedUsd: number };
const NEW = (name: string, extra: object = {}) => ({ name, countryIso: "US", city: CITY, ...extra });

async function researchRun(org: Awaited<ReturnType<typeof kit.makeOrg>>, seed = "plumber", extra: object = {}) {
  const e = await kit.run<{ chargedUsd: number }>(org.manager, "seo.keywords.estimate", { workspaceId: org.a, seed, countryIso: "US", city: CITY, ...extra });
  const s = await kit.run<Started>(org.manager, "seo.keywords.research", { workspaceId: org.a, seed, countryIso: "US", city: CITY, maxChargeUsd: e.chargedUsd, ...extra });
  expect(await runKeywordResearch(db, s.runId)).toEqual({ outcome: "done" });
  return s.runId;
}
const mcpAgent = async (org: Awaited<ReturnType<typeof kit.makeOrg>>): Promise<Actor> => {
  const made = (await kit.run<{ apiToken: { id: string } }>(org.owner, "apiTokens.create", { name: "seo2" })).apiToken;
  return { ...org.owner, surface: "mcp", actorType: "api_token", apiTokenId: made.id, scopes: ["read", "write"] };
};

describe("SEO2 keyword lists", () => {
  it("1. save fromRunId into a new list copies the numbers; saving again adds nothing; the 201st keyword is refused", async () => {
    const org = await kit.makeOrg();
    const runId = await researchRun(org);
    const rows = (await kit.run<{ rows: { keyword: string; searchVolume: number | null }[] }>(org.manager, "seo.keywords.get", { runId })).rows;
    const pick = rows.slice(0, 3).map((r) => r.keyword);
    const saved = await kit.run<Saved>(org.manager, "seo.lists.save", { workspaceId: org.a, newList: NEW("Austin plumbing"), keywords: pick, fromRunId: runId });
    expect(saved).toMatchObject({ added: 3, total: 3 });
    const got = await kit.run<Got>(org.manager, "seo.lists.get", { listId: saved.listId });
    expect(got.keywords.map((k) => k.keyword).sort()).toEqual([...pick].sort());
    expect(got.keywords[0]!.metrics?.searchVolume).toBe(rows.find((r) => r.keyword === got.keywords[0]!.keyword)!.searchVolume);
    expect(got.keywords.every((k) => k.metricsAt !== null)).toBe(true);
    const again = await kit.run<Saved>(org.manager, "seo.lists.save", { workspaceId: org.a, listId: saved.listId, keywords: pick, fromRunId: runId });
    expect(again).toMatchObject({ added: 0, total: 3 });
    const many = Array.from({ length: SEO_LISTS.maxKeywords }, (_, i) => `kw number ${i}`);
    expect(await codeOf(kit.run(org.manager, "seo.lists.save", { workspaceId: org.a, listId: saved.listId, keywords: many }))).toBe("INVALID_INPUT");
    expect((await kit.run<Got>(org.manager, "seo.lists.get", { listId: saved.listId })).keywords).toHaveLength(3);
    const index = await kit.run<Got>(org.manager, "seo.lists.get", { workspaceId: org.a });
    expect(index.lists).toEqual([expect.objectContaining({ name: "Austin plumbing", keywordCount: 3 })]);
  });

  it("2. a run of another place or another workspace is refused; a list name is unique per workspace ignoring case", async () => {
    const org = await kit.makeOrg();
    const runId = await researchRun(org);
    const gb = await kit.run<Saved>(org.manager, "seo.lists.save", { workspaceId: org.a, newList: { name: "UK", countryIso: "GB" }, keywords: ["plumber"] });
    const err = await kit.run(org.manager, "seo.lists.save", { workspaceId: org.a, listId: gb.listId, keywords: ["plumber"], fromRunId: runId }).catch((e: Error) => e.message);
    expect(err).toMatch(/different place than the list/);
    expect(await codeOf(kit.run(org.manager, "seo.lists.save", { workspaceId: org.b, newList: NEW("Other"), keywords: ["plumber"], fromRunId: runId }))).toBe("NOT_FOUND");
    await kit.run(org.manager, "seo.lists.save", { workspaceId: org.a, newList: NEW("Same"), keywords: ["a one"] });
    expect(await codeOf(kit.run(org.manager, "seo.lists.save", { workspaceId: org.a, newList: NEW("SAME"), keywords: ["a one"] }))).toBe("INVALID_INPUT");
  });

  it("3. remove keywords, then the list; a refresh run keeps its row with list_id null", async () => {
    const org = await kit.makeOrg();
    const s = await kit.run<Saved>(org.manager, "seo.lists.save", { workspaceId: org.a, newList: NEW("To remove"), keywords: ["plumber", "drain cleaning"] });
    const g = await kit.run<Got>(org.manager, "seo.lists.get", { listId: s.listId });
    const price = g.refresh!.chargedUsd;
    const started = await kit.run<Started>(org.manager, "seo.lists.refresh", { listId: s.listId, maxChargeUsd: price });
    expect(await kit.run<{ removed: number }>(org.manager, "seo.lists.remove", { listId: s.listId, keywords: ["plumber"] })).toMatchObject({ removed: 1 });
    expect((await kit.run<Got>(org.manager, "seo.lists.get", { listId: s.listId })).keywords).toHaveLength(1);
    await kit.run(org.manager, "seo.lists.remove", { listId: s.listId });
    expect(await codeOf(kit.run(org.manager, "seo.lists.get", { listId: s.listId }))).toBe("NOT_FOUND");
    const [run] = await db.select().from(seoRuns).where(eq(seoRuns.id, started.runId));
    expect(run!.listId).toBeNull();
    expect(await db.select().from(seoSavedKeywords).where(eq(seoSavedKeywords.listId, s.listId))).toHaveLength(0);
  });

  it("4. get { listId }: a manager sees the refresh price; a client viewer sees no price and no money field", async () => {
    const org = await kit.makeOrg();
    const s = await kit.run<Saved>(org.manager, "seo.lists.save", { workspaceId: org.a, newList: NEW("Prices"), keywords: ["plumber"] });
    const m = await kit.run<Got>(org.manager, "seo.lists.get", { listId: s.listId });
    expect(m.refresh).toMatchObject({ cached: false, source: "fixture" });
    expect(m.refresh!.chargedUsd).toBeGreaterThan(0);
    const v = await kit.run<Got>(org.viewerA, "seo.lists.get", { listId: s.listId });
    expect(v.refresh).toBeNull();
    expect(JSON.stringify(v)).not.toMatch(/chargedUsd|providerUsd|estimate/i);
    expect(await codeOf(kit.run(org.viewerA, "seo.lists.save", { workspaceId: org.a, listId: s.listId, keywords: ["x y"] }))).toBe("FORBIDDEN");
    expect(await codeOf(kit.run(org.viewerA, "seo.lists.refresh", { listId: s.listId, maxChargeUsd: 5 }))).toBe("FORBIDDEN");
  });

  it("5. refresh: below the price is refused; at the price it is queued at the price shown; a repeat is the same run at $0; done within 7 days is cached", async () => {
    const org = await kit.makeOrg();
    const s = await kit.run<Saved>(org.manager, "seo.lists.save", { workspaceId: org.a, newList: NEW("Refresh"), keywords: ["plumber", "drain cleaning"] });
    const e = (await kit.run<Got>(org.manager, "seo.lists.get", { listId: s.listId })).refresh!;
    const low = await kit.run(org.manager, "seo.lists.refresh", { listId: s.listId, maxChargeUsd: e.chargedUsd - 0.01 }).catch((x: Error) => x.message);
    expect(low).toMatch(/The price is now \$/);
    const first = await kit.run<Started>(org.manager, "seo.lists.refresh", { listId: s.listId, maxChargeUsd: e.chargedUsd });
    expect(first).toMatchObject({ status: "queued", cached: false });
    const [queued] = await db.select().from(seoRuns).where(eq(seoRuns.id, first.runId));
    expect(Number(queued!.estimateChargeUsd)).toBe(e.chargedUsd); // the price shown is the price on the row
    const jobs = await boss.fetch<{ runId: string }>(SEO_RUNS_QUEUE, { batchSize: 100 });
    expect(jobs.map((j) => j.data.runId)).toContain(first.runId);
    const during = await kit.run<Started>(org.manager, "seo.lists.refresh", { listId: s.listId, maxChargeUsd: 0 });
    expect(during).toMatchObject({ runId: first.runId, cached: true, chargedUsd: 0 });
    expect((await kit.run<Got>(org.manager, "seo.lists.get", { listId: s.listId })).activeRun).toMatchObject({ id: first.runId, status: "queued" });
    expect(await runSeoJob(db, first.runId)).toEqual({ outcome: "done" });
    const done = await kit.run<Started>(org.manager, "seo.lists.refresh", { listId: s.listId, maxChargeUsd: 0 });
    expect(done).toMatchObject({ runId: first.runId, cached: true, chargedUsd: 0 });
    const after = await kit.run<Got>(org.manager, "seo.lists.get", { listId: s.listId });
    expect(after.keywords.every((k) => k.metrics !== null && k.metricsAt !== null)).toBe(true);
    expect(after.refresh).toMatchObject({ cached: true, chargedUsd: 0 });
    // A new keyword changes the key: that is a new paid run.
    await kit.run(org.manager, "seo.lists.save", { workspaceId: org.a, listId: s.listId, keywords: ["roofer"] });
    const fresh = await kit.run<Started>(org.manager, "seo.lists.refresh", { listId: s.listId, maxChargeUsd: e.chargedUsd + 1 });
    expect(fresh.cached).toBe(false);
  });

  it("5b. removing a keyword and adding it again is not a free repeat of a refresh that left it without numbers", async () => {
    const org = await kit.makeOrg();
    const s = await kit.run<Saved>(org.manager, "seo.lists.save", { workspaceId: org.a, newList: NEW("Readd"), keywords: ["plumber", "drain cleaning"] });
    const price = (await kit.run<Got>(org.manager, "seo.lists.get", { listId: s.listId })).refresh!.chargedUsd;
    const first = await kit.run<Started>(org.manager, "seo.lists.refresh", { listId: s.listId, maxChargeUsd: price });
    await runSeoJob(db, first.runId);
    await kit.run(org.manager, "seo.lists.remove", { listId: s.listId, keywords: ["drain cleaning"] });
    await kit.run(org.manager, "seo.lists.save", { workspaceId: org.a, listId: s.listId, keywords: ["drain cleaning"] });
    const g = await kit.run<Got>(org.manager, "seo.lists.get", { listId: s.listId });
    expect(g.keywords.find((k) => k.keyword === "drain cleaning")!.metrics).toBeNull();
    expect(g.refresh).toMatchObject({ cached: false });
    const second = await kit.run<Started>(org.manager, "seo.lists.refresh", { listId: s.listId, maxChargeUsd: price + 1 });
    expect(second.cached).toBe(false);
    expect(second.runId).not.toBe(first.runId);
  });

  it("5c. a finished refresh with a note (city volume failed) is not a free repeat", async () => {
    const org = await kit.makeOrg();
    const s = await kit.run<Saved>(org.manager, "seo.lists.save", { workspaceId: org.a, newList: NEW("Noted"), keywords: ["plumber"] });
    const price = (await kit.run<Got>(org.manager, "seo.lists.get", { listId: s.listId })).refresh!.chargedUsd;
    const first = await kit.run<Started>(org.manager, "seo.lists.refresh", { listId: s.listId, maxChargeUsd: price });
    await db.update(seoRuns).set({ status: "done", note: "local_volume_failed", completedAt: new Date() }).where(eq(seoRuns.id, first.runId));
    const again = await kit.run<Started>(org.manager, "seo.lists.refresh", { listId: s.listId, maxChargeUsd: price });
    expect(again.cached).toBe(false);
    expect(again.runId).not.toBe(first.runId);
  });

  it("6. another organization's list is NOT_FOUND", async () => {
    const org = await kit.makeOrg();
    const other = await kit.makeOrg();
    const s = await kit.run<Saved>(other.manager, "seo.lists.save", { workspaceId: other.a, newList: NEW("Theirs"), keywords: ["plumber"] });
    for (const [name, input] of [["seo.lists.get", { listId: s.listId }], ["seo.lists.remove", { listId: s.listId }], ["seo.lists.refresh", { listId: s.listId, maxChargeUsd: 5 }]] as const) {
      expect(await codeOf(kit.run(org.manager, name, input))).toBe("NOT_FOUND");
    }
  });

  it("7. over MCP the refresh is a proposal whose preview names the price, and nothing is queued", async () => {
    const org = await kit.makeOrg();
    const s = await kit.run<Saved>(org.manager, "seo.lists.save", { workspaceId: org.a, newList: NEW("Mcp list"), keywords: ["plumber"] });
    const agent = await mcpAgent(org);
    const out = (await executeToolCall(db, agent, "seo.lists.refresh", { listId: s.listId, maxChargeUsd: 5 })) as { preview?: { summary: string } };
    expect(out.preview?.summary).toMatch(/\$\d+\.\d\d/);
    expect(out.preview?.summary).toMatch(/Mcp list/);
    expect(await db.select().from(seoRuns).where(eq(seoRuns.workspaceId, org.a))).toHaveLength(0);
    void and; void seoKeywordLists; void seoKeywordResearchRuns;
  });
});
