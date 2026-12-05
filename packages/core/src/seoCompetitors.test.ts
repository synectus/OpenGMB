import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { PgBoss } from "pg-boss";
import * as schema from "@opengmb/db";
import { createDb, platformDfsSpend, seoRuns, seoSiteCompetitors } from "@opengmb/db";
import type { Actor } from "./actor";
import { executeToolCall } from "./executor";
import { MockGoogleClient } from "./google/mock-client";
import { fixtureKeywordTransport, type SeoRunTransport } from "./seo/keywords/transport";
import { SEO_COMPETITOR_QUEUE, SEO_RUNS_QUEUE, runSeoJob } from "./seo/runs/run";
import { codeOf, makeKit } from "./testkit";

// SEO6: competitor websites and the keyword gap: list, suggestions, gap, price, cache, roles. Fixture source and own key; no live calls.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
const kit = makeKit(db, new MockGoogleClient());
const boss = new PgBoss(url);
beforeAll(async () => {
  await boss.start();
  await boss.createQueue(SEO_RUNS_QUEUE);
  await boss.createQueue(SEO_COMPETITOR_QUEUE);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await boss.stop();
  await kit.deactivateAll();
  await sql.end();
});
afterEach(() => vi.useRealTimers());

type Quote = { chargedUsd: number; cached: boolean; byo: boolean; source: string };
type Gap = {
  latest: { runId: string; note: string | null; chargedUsd: number | null; cached: boolean; competitors: { domain: string; complete: boolean }[]; rows: { keyword: string; sitePosition: number | null; cells: { state: string; position?: number }[] }[] } | null;
  pending: { runId: string } | null;
  failed: { runId: string } | null;
  quote: Quote | null;
  setChanged: boolean;
};
type Comp = {
  list: { domain: string; source: string }[];
  suggestions: { latest: { runId: string; cached: boolean; chargedUsd: number | null; items: { domain: string; added: boolean }[] } | null; quote: Quote | null; pending: unknown; failed: unknown };
  gap: Gap;
};
type Got = { site: { id: string; domain: string } | null; competitors: Comp | null; quote: unknown };
type Started = { runId: string; status: string; cached: boolean; chargedUsd: number };
type Updated = { competitors: string[]; added: number; removed: number };
const DOMAIN = "https://www.Riverside.Harbourlight.example/";
const RIVALS = ["rival-one.example", "rival-two.example", "rival-three.example"];

type Org = Awaited<ReturnType<typeof kit.makeOrg>>;
const mkSite = async (org: Org) => (await kit.run<{ siteId: string }>(org.manager, "seo.sites.save", { workspaceId: org.a, domain: DOMAIN, countryIso: "US" })).siteId;
const comp = (actor: Actor, siteId: string) => kit.run<Got>(actor, "seo.sites.get", { siteId, view: "competitors" }).then((g) => g.competitors!);
const setRivals = (org: Org, siteId: string, add: string[] = RIVALS) => kit.run<Updated>(org.manager, "seo.competitors.update", { siteId, add });
const runGap = (org: Org, siteId: string, max = 5) => kit.run<Started>(org.manager, "seo.competitors.run", { siteId, kind: "gap", maxChargeUsd: max });
const mcpAgent = async (org: Org): Promise<Actor> => {
  const made = (await kit.run<{ apiToken: { id: string } }>(org.owner, "apiTokens.create", { name: "seo6" })).apiToken;
  return { ...org.owner, surface: "mcp", actorType: "api_token", apiTokenId: made.id, scopes: ["read", "write"] };
};
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
/** The fixture transport that counts provider tasks. */
const counting = (n: { tasks: number }): SeoRunTransport => {
  const fx = fixtureKeywordTransport();
  return { ...fx, labsCompetitors: async (q) => (n.tasks++, fx.labsCompetitors(q)), labsIntersection: async (q) => (n.tasks++, fx.labsIntersection(q)) };
};

describe("SEO6 competitor websites and keyword gap", () => {
  it("1. update normalises, dedupes, marks typed, refuses the site itself, bad names, a 6th, other orgs and read-only roles", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSite(org);
    const r = await kit.run<Updated>(org.manager, "seo.competitors.update", { siteId, add: ["https://www.Rival-One.example/x", "rival-two.example", "rival-two.example"] });
    expect(r).toMatchObject({ competitors: ["rival-one.example", "rival-two.example"], added: 2, removed: 0 });
    expect((await comp(org.manager, siteId)).list.map((c) => c.source)).toEqual(["typed", "typed"]);
    expect(await kit.run<Updated>(org.manager, "seo.competitors.update", { siteId, add: ["rival-one.example"] })).toMatchObject({ added: 0 });
    for (const bad of ["riverside.harbourlight.example", "localhost", "10.0.0.1", "intranet"]) {
      expect(await codeOf(kit.run(org.manager, "seo.competitors.update", { siteId, add: [bad] })), bad).toBe("INVALID_INPUT");
    }
    // A subdomain of the site is part of the site (a lookalike name that only ends the same way is a different website).
    const sub = await kit.run(org.manager, "seo.competitors.update", { siteId, add: ["https://Blog.Riverside.Harbourlight.example/post"] }).catch((e: Error) => e);
    expect(await codeOf(Promise.reject(sub))).toBe("INVALID_INPUT");
    expect((sub as Error).message).toMatch(/blog\.riverside\.harbourlight\.example is a part of this site/);
    expect(await kit.run<Updated>(org.manager, "seo.competitors.update", { siteId, add: ["notriverside.harbourlight.example"] })).toMatchObject({ added: 1 });
    await kit.run(org.manager, "seo.competitors.update", { siteId, remove: ["notriverside.harbourlight.example"] });
    expect(await codeOf(kit.run(org.manager, "seo.competitors.update", { siteId, add: ["a.example", "b.example", "c.example", "d.example"] }))).toBe("INVALID_INPUT");
    expect(await codeOf(kit.run(org.manager, "seo.competitors.update", { siteId }))).toBe("INVALID_INPUT");
    expect(await kit.run<Updated>(org.manager, "seo.competitors.update", { siteId, remove: ["rival-one.example", "never-added.example"] })).toMatchObject({ competitors: ["rival-two.example"], removed: 1 });
    const other = await kit.makeOrg();
    expect(await codeOf(kit.run(other.manager, "seo.competitors.update", { siteId, add: ["x.example"] }))).toBe("NOT_FOUND");
    expect(await codeOf(kit.run(other.manager, "seo.competitors.run", { siteId, kind: "gap", maxChargeUsd: 5 }))).toBe("NOT_FOUND");
    expect(await codeOf(kit.run(other.manager, "seo.sites.get", { siteId, view: "competitors" }))).toBe("NOT_FOUND");
    expect(await codeOf(kit.run(org.viewerA, "seo.competitors.update", { siteId, add: ["x.example"] }))).toBe("FORBIDDEN");
    expect(await codeOf(kit.run(org.viewerA, "seo.competitors.run", { siteId, kind: "suggest", maxChargeUsd: 5 }))).toBe("FORBIDDEN");
  });

  it("2. suggest: ten suggestions, adding one stores source suggested and marks it added", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSite(org);
    const q = (await comp(org.manager, siteId)).suggestions.quote!;
    expect(q).toMatchObject({ source: "fixture", cached: false });
    const r = await kit.run<Started>(org.manager, "seo.competitors.run", { siteId, kind: "suggest", maxChargeUsd: q.chargedUsd });
    expect(r).toMatchObject({ status: "queued", cached: false });
    expect(await runSeoJob(db, r.runId)).toEqual({ outcome: "done" });
    const got = await comp(org.manager, siteId);
    expect(got.suggestions.latest!.items).toHaveLength(10);
    const pick = got.suggestions.latest!.items[0]!.domain;
    await kit.run(org.manager, "seo.competitors.update", { siteId, add: [pick] });
    const after = await comp(org.manager, siteId);
    expect(after.list).toEqual([expect.objectContaining({ domain: pick, source: "suggested" })]);
    expect(after.suggestions.latest!.items.find((i) => i.domain === pick)!.added).toBe(true);
  });

  it("3. gap for 3 competitors (Done-when): rows exist, each with a top-10 competitor and the site not in the top 10", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSite(org);
    await setRivals(org, siteId);
    const quote = (await comp(org.manager, siteId)).gap.quote!;
    expect(quote.chargedUsd).toBe(0.19);
    expect(Number(JSON.stringify(quote.chargedUsd))).toBe(0.19);
    const r = await runGap(org, siteId, quote.chargedUsd);
    const [row] = await db.select().from(seoRuns).where(eq(seoRuns.id, r.runId));
    expect(row).toMatchObject({ kind: "keyword_gap", cacheKey: expect.stringMatching(/^gap\|.*\|top10$/) });
    expect(Number(row!.estimateChargeUsd)).toBe(quote.chargedUsd);
    expect((row!.result as { competitors: string[] }).competitors).toEqual(RIVALS.slice().sort());
    expect(await runSeoJob(db, r.runId)).toEqual({ outcome: "done" });
    const gap = (await comp(org.manager, siteId)).gap;
    const rows = gap.latest!.rows;
    console.log("gap rows", rows.length, "competitors", gap.latest!.competitors.length);
    expect(rows.length).toBeGreaterThan(0);
    for (const x of rows) {
      expect(x.cells.some((c) => c.state === "ranks" && c.position! <= 10)).toBe(true);
      expect(x.sitePosition === null || x.sitePosition > 10).toBe(true);
    }
    expect(rows.some((x) => x.sitePosition !== null)).toBe(true);
  });

  it("4. cache: free inside 7 days, new at 8; a changed set is paid and keeps the old result visible; A, B, A returns A's result", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSite(org);
    await setRivals(org, siteId);
    const first = await runGap(org, siteId);
    await runSeoJob(db, first.runId);
    expect(await runGap(org, siteId, 0)).toMatchObject({ runId: first.runId, cached: true, chargedUsd: 0 });
    let g = (await comp(org.manager, siteId)).gap;
    expect(g.quote).toMatchObject({ cached: true, chargedUsd: 0 });
    expect(g.setChanged).toBe(false);

    await kit.run(org.manager, "seo.competitors.update", { siteId, remove: [RIVALS[2]!] });
    g = (await comp(org.manager, siteId)).gap;
    expect(g.quote!.cached).toBe(false);
    expect(g.setChanged).toBe(true);
    expect(g.latest!.runId).toBe(first.runId);
    expect(g.latest!.competitors).toHaveLength(3);
    const second = await runGap(org, siteId);
    expect(second.runId).not.toBe(first.runId);
    await runSeoJob(db, second.runId);
    expect((await comp(org.manager, siteId)).gap.latest!.runId).toBe(second.runId);

    await kit.run(org.manager, "seo.competitors.update", { siteId, add: [RIVALS[2]!] });
    g = (await comp(org.manager, siteId)).gap;
    expect(g.quote).toMatchObject({ cached: true, chargedUsd: 0 });
    expect(g.latest!.runId).toBe(first.runId);
    expect(g.setChanged).toBe(false);

    await db.update(seoRuns).set({ createdAt: daysAgo(8) }).where(inArray(seoRuns.id, [first.runId, second.runId]));
    const again = await runGap(org, siteId);
    expect(again.cached).toBe(false);
    expect(again.runId).not.toBe(first.runId);
  });

  it("5. while a new check runs the last result stays and pending is set; a failure sets failed and keeps the result; another data source sets neither", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSite(org);
    await setRivals(org, siteId);
    const first = await runGap(org, siteId);
    await runSeoJob(db, first.runId);
    await db.update(seoRuns).set({ createdAt: daysAgo(8) }).where(eq(seoRuns.id, first.runId));
    const second = await runGap(org, siteId);
    let g = (await comp(org.manager, siteId)).gap;
    expect(g.pending!.runId).toBe(second.runId);
    expect(g.latest!.runId).toBe(first.runId);
    await db.update(seoRuns).set({ status: "failed", error: "down" }).where(eq(seoRuns.id, second.runId));
    g = (await comp(org.manager, siteId)).gap;
    expect(g.pending).toBeNull();
    expect(g.failed!.runId).toBe(second.runId);
    expect(g.latest!.runId).toBe(first.runId);
    await db.update(seoRuns).set({ dataSource: "sandbox" }).where(eq(seoRuns.id, second.runId));
    g = (await comp(org.manager, siteId)).gap;
    expect(g.failed).toBeNull();
    expect(g.pending).toBeNull();
  });

  it("6. two identical requests at once make one run, one set of provider tasks and the same runId", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSite(org);
    await setRivals(org, siteId);
    const [a, b] = await Promise.all([runGap(org, siteId), runGap(org, siteId)]);
    expect(a.runId).toBe(b.runId);
    expect(await db.select().from(seoRuns).where(eq(seoRuns.workspaceId, org.a))).toHaveLength(1);
    const n = { tasks: 0 };
    await runSeoJob(db, a.runId, { transport: counting(n) });
    expect(n.tasks).toBe(6);
  });

  it("7. money across runs: 7 provider tasks (6 gap, 1 suggest), one live spend row each; the identical second gap run is a cache hit with nothing new; a client role sees no money, a manager sees a charge above 0", async () => {
    vi.stubEnv("DATAFORSEO_LOGIN", "login");
    vi.stubEnv("DATAFORSEO_PASSWORD", "password");
    vi.stubEnv("DFS_PLATFORM_DAILY_CAP_USD", "1000000000");
    try {
      const org = await kit.makeOrg();
      const siteId = await mkSite(org);
      await setRivals(org, siteId);
      const q = (await comp(org.manager, siteId)).gap.quote!;
      expect(q).toMatchObject({ source: "live", chargedUsd: 0.19 });
      const n = { tasks: 0 };
      // A live transport that costs money: the run is really charged, so the manager canary below is a number above 0.
      const live = (): SeoRunTransport => {
        const t = counting(n);
        return {
          ...t,
          fixture: false,
          labsIntersection: async (x) => ({ ...(await t.labsIntersection(x)), costUsd: 0.012 }),
          labsCompetitors: async (x) => ({ ...(await t.labsCompetitors(x)), costUsd: 0.012 }),
        };
      };
      const first = await runGap(org, siteId, q.chargedUsd);
      await runSeoJob(db, first.runId, { transport: live() });
      const sugQuote = (await comp(org.manager, siteId)).suggestions.quote!;
      const sug = await kit.run<Started>(org.manager, "seo.competitors.run", { siteId, kind: "suggest", maxChargeUsd: sugQuote.chargedUsd });
      await runSeoJob(db, sug.runId, { transport: live() });
      const second = await runGap(org, siteId, q.chargedUsd);
      expect(second).toMatchObject({ runId: first.runId, cached: true, chargedUsd: 0 });
      // Counted by this organization's own runs: other test files write spend rows into the same table at the same time.
      const runs = await db.select().from(seoRuns).where(eq(seoRuns.workspaceId, org.a));
      const spendIds = runs.flatMap((r) => (r.spendId ? [r.spendId] : []));
      const spendRows = spendIds.length ? await db.select().from(platformDfsSpend).where(inArray(platformDfsSpend.id, spendIds)) : [];
      console.log("tasks", n.tasks, "runs", runs.length, "spend rows", spendRows.length);
      expect(n.tasks).toBe(7);
      expect(runs).toHaveLength(2);
      expect(spendRows).toHaveLength(2);
      const gapRun = runs.find((r) => r.id === first.runId)!;
      expect(Number(gapRun.chargedUsd)).toBeGreaterThan(0);
      expect(Number(gapRun.chargedUsd)).toBeLessThanOrEqual(q.chargedUsd);

      // The client role reads after a LIVE finished run: no money anywhere. A manager sees numbers (canary).
      const mine = await comp(org.manager, siteId);
      expect(mine.gap.latest!.chargedUsd).toBeGreaterThan(0);
      expect(mine.gap.latest!.chargedUsd).toBe(Number(gapRun.chargedUsd));
      expect(mine.suggestions.latest!.chargedUsd).toBeGreaterThan(0);
      expect(mine.gap.quote).not.toBeNull();
      expect(mine.suggestions.quote).not.toBeNull();
      const v = await comp(org.viewerA, siteId);
      expect(v.gap.latest!.rows.length).toBeGreaterThan(0);
      expect(v.gap.quote).toBeNull();
      expect(v.suggestions.quote).toBeNull();
      expect(v.gap.latest!.chargedUsd).toBeNull();
      expect(v.suggestions.latest!.chargedUsd).toBeNull();
      expect(JSON.stringify(v)).not.toContain("$");
      expect(JSON.stringify(v)).not.toMatch(/chargedUsd":\d/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("11. the result is labelled stored and free only when the finished run shown is the one reusable; a queued new run next to an older result is not", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSite(org);
    await setRivals(org, siteId);
    const gap1 = await runGap(org, siteId);
    const sug1 = await kit.run<Started>(org.manager, "seo.competitors.run", { siteId, kind: "suggest", maxChargeUsd: 5 });
    await runSeoJob(db, gap1.runId);
    await runSeoJob(db, sug1.runId);
    let c = await comp(org.manager, siteId);
    expect([c.gap.latest!.cached, c.suggestions.latest!.cached]).toEqual([true, true]);
    await db.update(seoRuns).set({ createdAt: daysAgo(8) }).where(inArray(seoRuns.id, [gap1.runId, sug1.runId]));
    const gap2 = await runGap(org, siteId);
    const sug2 = await kit.run<Started>(org.manager, "seo.competitors.run", { siteId, kind: "suggest", maxChargeUsd: 5 });
    c = await comp(org.manager, siteId);
    expect(c.gap.pending!.runId).toBe(gap2.runId);
    expect(c.gap.latest!.runId).toBe(gap1.runId);
    expect(c.gap.latest!.cached).toBe(false);
    expect((c.suggestions.pending as { runId: string }).runId).toBe(sug2.runId);
    expect(c.suggestions.latest!.runId).toBe(sug1.runId);
    expect(c.suggestions.latest!.cached).toBe(false);
  });

  it("8. the read makes the same number of queries for 1 and 5 competitors", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSite(org);
    let n = 0;
    const counted = makeKit(drizzle(sql, { schema, logger: { logQuery: () => void n++ } }), new MockGoogleClient());
    await setRivals(org, siteId, [RIVALS[0]!]);
    await counted.run(org.manager, "seo.sites.get", { siteId, view: "competitors" });
    n = 0;
    await counted.run(org.manager, "seo.sites.get", { siteId, view: "competitors" });
    const one = n;
    await setRivals(org, siteId, ["a.example", "b.example", "c.example", "d.example"]);
    n = 0;
    await counted.run(org.manager, "seo.sites.get", { siteId, view: "competitors" });
    console.log("queries", one, n);
    expect(one).toBeGreaterThan(0);
    expect(n).toBe(one);
  });

  it("9. over MCP the run is a proposal naming the site, the competitors and the price; nothing is queued; the price cap is enforced; own key passes with 0", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSite(org);
    await setRivals(org, siteId);
    const agent = await mcpAgent(org);
    const out = (await executeToolCall(db, agent, "seo.competitors.run", { siteId, kind: "gap", maxChargeUsd: 5 })) as { preview?: { summary: string } };
    expect(out.preview?.summary).toMatch(/riverside\.harbourlight\.example/);
    expect(out.preview?.summary).toMatch(/rival-one\.example, rival-three\.example, rival-two\.example/);
    expect(out.preview?.summary).toMatch(/\$\d+\.\d\d|free/);
    expect(await db.select().from(seoRuns).where(eq(seoRuns.workspaceId, org.a))).toHaveLength(0);

    vi.stubEnv("DATAFORSEO_LOGIN", "login");
    vi.stubEnv("DATAFORSEO_PASSWORD", "password");
    vi.stubEnv("DFS_PLATFORM_DAILY_CAP_USD", "1000000000");
    try {
      const low = await runGap(org, siteId, 0.05).catch((e: Error) => e.message);
      expect(low).toMatch(/The price is now \$0\.19/);
      const own = await kit.makeOrg();
      await kit.run(own.owner, "geogrid.byoKey.set", { login: `own-${Math.random().toString(36).slice(2, 8)}@example.com`, password: "pw-SECRET-1234" });
      const ownSite = await mkSite(own);
      await setRivals(own, ownSite);
      const r = await runGap(own, ownSite, 0);
      expect(r.chargedUsd).toBe(0);
      const [run] = await db.select().from(seoRuns).where(eq(seoRuns.id, r.runId));
      expect(run).toMatchObject({ byo: true, dataSource: "live", spendId: null });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("10. an empty set refuses a gap check; a competitor removed after the request does not change the frozen set", async () => {
    const org = await kit.makeOrg();
    const siteId = await mkSite(org);
    expect(await codeOf(runGap(org, siteId))).toBe("INVALID_INPUT");
    await setRivals(org, siteId);
    const r = await runGap(org, siteId);
    await db.delete(seoSiteCompetitors).where(eq(seoSiteCompetitors.siteId, siteId));
    expect(await runSeoJob(db, r.runId)).toEqual({ outcome: "done" });
    expect((await db.select().from(seoRuns).where(eq(seoRuns.id, r.runId)))[0]!.result).toEqual({ competitors: RIVALS.slice().sort() });
  });
});
