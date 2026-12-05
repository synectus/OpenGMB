import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { createDb, seoDomainSnapshots, seoRuns, seoSites } from "@opengmb/db";
import type { Actor } from "./actor";
import { executeToolCall } from "./executor";
import { MockGoogleClient } from "./google/mock-client";
import { SEO_RUNS_QUEUE, runSeoJob } from "./seo/runs/run";
import { codeOf, makeKit } from "./testkit";

// SEO5: saved sites and the domain check: price, check, read, repeat. Fixture source and own key; no live calls.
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

type Quote = { chargedUsd: number; providerUsd: number; cached: boolean; cachedAt: string | null; source: string; byo: boolean };
type Run = { runId: string; status: string; note: string | null; chargedUsd: number | null; cached?: boolean };
type Latest = Run & {
  cached: boolean;
  overview: { etv: number; keywords: number } | null;
  rankedKeywords: { items: unknown[] } | null;
  topPages: { items: unknown[] } | null;
};
type Got = { sites: { id: string; domain: string; etv: number | null; lastCheckedAt: string | null }[]; site: { id: string; domain: string; countryIso: string } | null; latest: Latest | null; history: Run[]; quote: Quote | null };
type Saved = { siteId: string; domain: string; created: boolean };
type Started = { runId: string; status: string; cached: boolean; chargedUsd: number };
const DOMAIN = "https://www.Riverside.Harbourlight.example/";
const save = (org: { manager: Actor; a: string }, extra: object = {}) => kit.run<Saved>(org.manager, "seo.sites.save", { workspaceId: org.a, domain: DOMAIN, countryIso: "US", ...extra });
const mcpAgent = async (org: Awaited<ReturnType<typeof kit.makeOrg>>): Promise<Actor> => {
  const made = (await kit.run<{ apiToken: { id: string } }>(org.owner, "apiTokens.create", { name: "seo5" })).apiToken;
  return { ...org.owner, surface: "mcp", actorType: "api_token", apiTokenId: made.id, scopes: ["read", "write"] };
};
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);

describe("SEO5 sites and domain overview", () => {
  it("1. save normalises, is idempotent per domain, refuses bad domains and the 51st site", async () => {
    const org = await kit.makeOrg();
    const loc = await org.mkLoc(org.a, {});
    const first = await save(org, { locationId: loc.row.id });
    expect(first).toMatchObject({ domain: "riverside.harbourlight.example", created: true });
    expect(await save(org)).toMatchObject({ siteId: first.siteId, created: false });
    expect(await codeOf(kit.run(org.manager, "seo.sites.save", { workspaceId: org.a, domain: "localhost", countryIso: "US" }))).toBe("INVALID_INPUT");
    const rows = Array.from({ length: 49 }, (_, i) => ({ orgId: org.orgId, workspaceId: org.a, domain: `bulk${i}.example`, countryIso: "US", languageCode: "en" }));
    await db.insert(seoSites).values(rows);
    expect(await codeOf(kit.run(org.manager, "seo.sites.save", { workspaceId: org.a, domain: "one-too-many.example", countryIso: "US" }))).toBe("INVALID_INPUT");
  });

  it("2. get lists the site; get { siteId } has a fixture quote for a manager, and no money for a client viewer", async () => {
    const org = await kit.makeOrg();
    const s = await save(org);
    const list = await kit.run<Got>(org.manager, "seo.sites.get", { workspaceId: org.a });
    expect(list.sites.map((x) => x.id)).toEqual([s.siteId]);
    const g = await kit.run<Got>(org.manager, "seo.sites.get", { siteId: s.siteId });
    expect(g.quote).toMatchObject({ source: "fixture", cached: false });
    expect(g.latest).toBeNull();
    const v = await kit.run<Got>(org.viewerA, "seo.sites.get", { siteId: s.siteId });
    expect(v.quote).toBeNull();
    expect(JSON.stringify(v)).not.toMatch(/chargedUsd":\d/);
    // After a finished run: a client viewer still sees no money anywhere; a manager sees numbers (the canary).
    const r = await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: g.quote!.chargedUsd });
    expect(await runSeoJob(db, r.runId)).toEqual({ outcome: "done" });
    const vAfter = await kit.run<Got>(org.viewerA, "seo.sites.get", { siteId: s.siteId });
    expect(vAfter.latest!.status).toBe("done");
    expect(vAfter.quote).toBeNull();
    expect(vAfter.latest!.chargedUsd).toBeNull();
    expect(vAfter.history.length).toBeGreaterThan(0);
    for (const h of vAfter.history) expect(h.chargedUsd).toBeNull();
    const mAfter = await kit.run<Got>(org.manager, "seo.sites.get", { siteId: s.siteId });
    expect(typeof mAfter.quote!.chargedUsd).toBe("number");
    expect(typeof mAfter.latest!.chargedUsd).toBe("number");
    expect(mAfter.history.length).toBeGreaterThan(0);
    for (const h of mAfter.history) expect(typeof h.chargedUsd).toBe("number");
  });

  it("2b. saving a domain that exists with another country is refused; the same country stays idempotent", async () => {
    const org = await kit.makeOrg();
    const first = await save(org);
    await expect(save(org, { countryIso: "GB" })).rejects.toThrow("This site is already saved for US. Remove it to change the country.");
    expect(await codeOf(save(org, { countryIso: "GB" }))).toBe("INVALID_INPUT");
    expect(await save(org)).toMatchObject({ siteId: first.siteId, created: false });
  });

  it("3. refresh queues a run, the job finishes it, get returns visits, 100 keywords and 50 pages", async () => {
    const org = await kit.makeOrg();
    const s = await save(org);
    const q = (await kit.run<Got>(org.manager, "seo.sites.get", { siteId: s.siteId })).quote!;
    const r = await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: q.chargedUsd });
    expect(r).toMatchObject({ status: "queued", cached: false });
    const [row] = await db.select().from(seoRuns).where(eq(seoRuns.id, r.runId));
    expect(row).toMatchObject({ kind: "domain", siteId: s.siteId, targetDomain: "riverside.harbourlight.example", byo: false });
    expect(Number(row!.estimateChargeUsd)).toBe(q.chargedUsd);
    expect(await runSeoJob(db, r.runId)).toEqual({ outcome: "done" });
    const g = await kit.run<Got>(org.manager, "seo.sites.get", { siteId: s.siteId });
    expect(g.latest!.overview!.etv).toBeGreaterThan(0);
    expect(g.latest!.overview!.keywords).toBeGreaterThan(0);
    expect(g.latest!.rankedKeywords!.items).toHaveLength(100);
    expect(g.latest!.topPages!.items).toHaveLength(50);
    const list = await kit.run<Got>(org.viewerA, "seo.sites.get", { workspaceId: org.a });
    expect(list.sites[0]!.etv).toBeGreaterThan(0);
    expect(list.sites[0]!.lastCheckedAt).not.toBeNull();
  });

  it("3b. FX3: a result stored in the old order is read in the deterministic order (keywords by visits, position, searches, keyword; pages by visits, keyword count, URL)", async () => {
    const org = await kit.makeOrg();
    const s = await save(org);
    const q = (await kit.run<Got>(org.manager, "seo.sites.get", { siteId: s.siteId })).quote!;
    const r = await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: q.chargedUsd });
    expect(await runSeoJob(db, r.runId)).toEqual({ outcome: "done" });
    const kw = (keyword: string, position: number, searchVolume: number | null, etv: number | null) => ({ keyword, position, searchVolume, url: null, etv, difficulty: null, intent: null, isNew: false });
    // Stored before FX2: positions 85, 27, 64, 75, 69, 79 with every visit 0, plus two rows with visits.
    const stored = [kw("b", 85, 10, 0), kw("a", 27, 10, 0), kw("c", 64, 500, 0), kw("d", 75, 10, 0), kw("low", 3, 10, 2), kw("high", 9, 10, 9), kw("e", 27, 900, 0)];
    const pages = [{ url: "https://x.example/b", etv: 0, keywords: 1, top3: 0 }, { url: "https://x.example/a", etv: 0, keywords: 1, top3: 0 }, { url: "https://x.example/many", etv: 0, keywords: 7, top3: 0 }, { url: "https://x.example/top", etv: 5, keywords: 1, top3: 0 }];
    await db.update(seoDomainSnapshots).set({ payload: { total: 7, items: stored } }).where(and(eq(seoDomainSnapshots.runId, r.runId), eq(seoDomainSnapshots.kind, "ranked_keywords")));
    await db.update(seoDomainSnapshots).set({ payload: { total: 4, items: pages } }).where(and(eq(seoDomainSnapshots.runId, r.runId), eq(seoDomainSnapshots.kind, "top_pages")));
    const g = await kit.run<Got>(org.manager, "seo.sites.get", { siteId: s.siteId });
    expect(g.latest!.rankedKeywords!.items.map((i) => (i as { keyword: string }).keyword)).toEqual(["high", "low", "e", "a", "c", "d", "b"]);
    expect((g.latest!.rankedKeywords as unknown as { total: number }).total).toBe(7);
    expect(g.latest!.topPages!.items.map((i) => (i as { url: string }).url)).toEqual(["https://x.example/top", "https://x.example/many", "https://x.example/a", "https://x.example/b"]);
  });

  it("4. a repeat inside 7 days is the stored run at $0 and the quote says so; at 8 days it is a new run", async () => {
    const org = await kit.makeOrg();
    const s = await save(org);
    const q = (await kit.run<Got>(org.manager, "seo.sites.get", { siteId: s.siteId })).quote!;
    const first = await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: q.chargedUsd });
    await runSeoJob(db, first.runId);
    expect(await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: 0 })).toMatchObject({ runId: first.runId, cached: true, chargedUsd: 0 });
    const g = await kit.run<Got>(org.manager, "seo.sites.get", { siteId: s.siteId });
    expect(g.quote).toMatchObject({ cached: true, chargedUsd: 0 });
    expect(g.quote!.cachedAt).not.toBeNull();
    expect(g.latest!.cached).toBe(true);
    await db.update(seoRuns).set({ createdAt: daysAgo(8) }).where(eq(seoRuns.id, first.runId));
    const again = await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: q.chargedUsd });
    expect(again.cached).toBe(false);
    expect(again.runId).not.toBe(first.runId);
  });

  it("5. the same domain in another workspace of the same organization is not a cache hit", async () => {
    const org = await kit.makeOrg();
    const a = await save(org);
    const b = await kit.run<Saved>(org.manager, "seo.sites.save", { workspaceId: org.b, domain: DOMAIN, countryIso: "US" });
    const first = await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: a.siteId, maxChargeUsd: 5 });
    await runSeoJob(db, first.runId);
    const g = await kit.run<Got>(org.manager, "seo.sites.get", { siteId: b.siteId });
    expect(g.quote!.cached).toBe(false);
    expect(g.latest).toBeNull();
    const second = await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: b.siteId, maxChargeUsd: 5 });
    expect(second.cached).toBe(false);
    expect(second.runId).not.toBe(first.runId);
  });

  it("6. a partial run is a cache hit for 24 hours only; a no_data run is one for 7 days", async () => {
    const org = await kit.makeOrg();
    const s = await save(org);
    const first = await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: 5 });
    await runSeoJob(db, first.runId);
    await db.update(seoRuns).set({ note: "partial" }).where(eq(seoRuns.id, first.runId));
    expect(await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: 0 })).toMatchObject({ runId: first.runId, cached: true });
    await db.update(seoRuns).set({ createdAt: new Date(Date.now() - 25 * 3_600_000) }).where(eq(seoRuns.id, first.runId));
    const second = await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: 5 });
    expect(second.cached).toBe(false);
    await runSeoJob(db, second.runId);
    await db.update(seoRuns).set({ note: "no_data" }).where(eq(seoRuns.id, second.runId));
    expect(await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: 0 })).toMatchObject({ runId: second.runId, cached: true });
  });

  it("7. maxChargeUsd below the live price is refused; own key passes with maxChargeUsd 0", async () => {
    vi.stubEnv("DATAFORSEO_LOGIN", "login");
    vi.stubEnv("DATAFORSEO_PASSWORD", "password");
    vi.stubEnv("DFS_PLATFORM_DAILY_CAP_USD", "1000000000");
    try {
      const org = await kit.makeOrg();
      const s = await save(org);
      const q = (await kit.run<Got>(org.manager, "seo.sites.get", { siteId: s.siteId })).quote!;
      expect(q).toMatchObject({ source: "live", chargedUsd: 0.07 });
      const low = await kit.run(org.manager, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: q.chargedUsd - 0.01 }).catch((e: Error) => e.message);
      expect(low).toMatch(/The price is now \$0\.07/);
      expect(await db.select().from(seoRuns).where(eq(seoRuns.workspaceId, org.a))).toHaveLength(0);

      const own = await kit.makeOrg();
      await kit.run(own.owner, "geogrid.byoKey.set", { login: `own-${Math.random().toString(36).slice(2, 8)}@example.com`, password: "pw-SECRET-1234" });
      const os = await save(own);
      const oq = (await kit.run<Got>(own.manager, "seo.sites.get", { siteId: os.siteId })).quote!;
      expect(oq).toMatchObject({ byo: true, source: "live", chargedUsd: 0 });
      const r = await kit.run<Started>(own.manager, "seo.sites.refresh", { siteId: os.siteId, maxChargeUsd: 0 });
      expect(r.chargedUsd).toBe(0);
      const [run] = await db.select().from(seoRuns).where(eq(seoRuns.id, r.runId));
      expect(run).toMatchObject({ byo: true, dataSource: "live", spendId: null });
      expect(Number(run!.estimateChargeUsd)).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("8. remove keeps the runs (site_id null); another org's site is NOT_FOUND everywhere; a location of another workspace is NOT_FOUND", async () => {
    const org = await kit.makeOrg();
    const other = await kit.makeOrg();
    const s = await save(org);
    const r = await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: 5 });
    for (const [name, input] of [["seo.sites.get", { siteId: s.siteId }], ["seo.sites.remove", { siteId: s.siteId }], ["seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: 5 }]] as const) {
      expect(await codeOf(kit.run(other.manager, name, input))).toBe("NOT_FOUND");
    }
    expect(await codeOf(kit.run(other.manager, "seo.sites.save", { workspaceId: other.a, domain: DOMAIN, countryIso: "US", locationId: (await org.mkLoc(org.a, {})).row.id }))).toBe("NOT_FOUND");
    const elsewhere = await org.mkLoc(org.b, {});
    expect(await codeOf(kit.run(org.manager, "seo.sites.save", { workspaceId: org.a, domain: "other.example", countryIso: "US", locationId: elsewhere.row.id }))).toBe("NOT_FOUND");
    expect(await codeOf(kit.run(org.viewerA, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: 5 }))).toBe("FORBIDDEN");
    expect(await kit.run(org.manager, "seo.sites.remove", { siteId: s.siteId })).toEqual({ removed: true });
    expect(await db.select().from(seoSites).where(eq(seoSites.id, s.siteId))).toHaveLength(0);
    const [run] = await db.select().from(seoRuns).where(eq(seoRuns.id, r.runId));
    expect(run!.siteId).toBeNull();
  });

  it("9. over MCP the refresh is a proposal whose preview names the domain and the price, and nothing is queued", async () => {
    const org = await kit.makeOrg();
    const s = await save(org);
    const agent = await mcpAgent(org);
    const out = (await executeToolCall(db, agent, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: 5 })) as { preview?: { summary: string } };
    expect(out.preview?.summary).toMatch(/riverside\.harbourlight\.example/);
    expect(out.preview?.summary).toMatch(/\$\d+\.\d\d|free/);
    expect(await db.select().from(seoRuns).where(eq(seoRuns.workspaceId, org.a))).toHaveLength(0);
  });

  it("10. removing and re-adding inside 7 days shows the stored result and the quote calls it free", async () => {
    const org = await kit.makeOrg();
    const s = await save(org);
    const first = await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: 5 });
    await runSeoJob(db, first.runId);
    await kit.run(org.manager, "seo.sites.remove", { siteId: s.siteId });
    const again = await save(org);
    expect(again.siteId).not.toBe(s.siteId);
    const g = await kit.run<Got>(org.manager, "seo.sites.get", { siteId: again.siteId });
    expect(g.latest!.runId).toBe(first.runId);
    expect(g.latest!.rankedKeywords!.items).toHaveLength(100);
    expect(g.quote).toMatchObject({ cached: true, chargedUsd: 0 });
    expect(await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: again.siteId, maxChargeUsd: 0 })).toMatchObject({ runId: first.runId, cached: true, chargedUsd: 0 });
  });

  it("11. the same domain in another country shows nothing of the first country's run and a paid quote", async () => {
    const org = await kit.makeOrg();
    const us = await save(org);
    const first = await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: us.siteId, maxChargeUsd: 5 });
    await runSeoJob(db, first.runId);
    await kit.run(org.manager, "seo.sites.remove", { siteId: us.siteId });
    const gb = await save(org, { countryIso: "GB" });
    const g = await kit.run<Got>(org.manager, "seo.sites.get", { siteId: gb.siteId });
    expect(g.latest).toBeNull();
    expect(g.quote).toMatchObject({ cached: false });
    expect(g.quote!.chargedUsd).toBeGreaterThan(0);
  });

  it("8. while a new check runs the last result stays with a pending object; a failed newest check shows its note and the old result", async () => {
    const org = await kit.makeOrg();
    const s = await save(org);
    const first = await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: 5 });
    await runSeoJob(db, first.runId);
    await db.update(seoRuns).set({ createdAt: daysAgo(8) }).where(eq(seoRuns.id, first.runId));
    const second = await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: 5 });
    type G2 = Got & { pending: { runId: string; status: string; startedAt: string | null } | null; failed: { runId: string; error: string | null } | null };
    const g = await kit.run<G2>(org.viewerA, "seo.sites.get", { siteId: s.siteId });
    expect(g.latest!.runId).toBe(first.runId);
    expect(g.latest!.overview!.etv).toBeGreaterThan(0);
    expect(g.pending).toMatchObject({ runId: second.runId, status: "queued", startedAt: null });
    expect(g.failed).toBeNull();
    await db.update(seoRuns).set({ status: "failed", error: "stale" }).where(eq(seoRuns.id, second.runId));
    const f = await kit.run<G2>(org.viewerA, "seo.sites.get", { siteId: s.siteId });
    expect(f.latest!.runId).toBe(first.runId);
    expect(f.pending).toBeNull();
    expect(f.failed).toMatchObject({ runId: second.runId, error: "stale" });
    // eleven failures later the old good result is still there
    const [row] = await db.select().from(seoRuns).where(eq(seoRuns.id, second.runId));
    await db.insert(seoRuns).values(Array.from({ length: 11 }, (_, i) => ({ orgId: org.orgId, workspaceId: org.a, siteId: s.siteId, kind: "domain" as const, targetDomain: row!.targetDomain, countryIso: "US", languageCode: "en", cacheKey: row!.cacheKey, dataSource: "fixture" as const, status: "failed" as const, estimateChargeUsd: "0.0700", providerEstimateUsd: "0.054120", createdAt: new Date(Date.now() + (i + 1) * 1000) })));
    const many = await kit.run<G2>(org.viewerA, "seo.sites.get", { siteId: s.siteId });
    expect(many.history).toHaveLength(10);
    expect(many.latest!.runId).toBe(first.runId);
  });

  it("9. history keeps the checks of every data source; the cache lookup still uses the current one", async () => {
    const org = await kit.makeOrg();
    const s = await save(org);
    const first = await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: 5 });
    await runSeoJob(db, first.runId);
    await db.update(seoRuns).set({ dataSource: "live" }).where(eq(seoRuns.id, first.runId));
    const g = await kit.run<Got>(org.manager, "seo.sites.get", { siteId: s.siteId });
    expect(g.history.map((h) => h.runId)).toEqual([first.runId]);
    expect(g.latest).toBeNull(); // a live result is not shown as the fixture source's own
    expect(g.quote!.cached).toBe(false); // and it is not a cache hit for the fixture source
  });

  it("9b. a queued and a failed run from another data source are not pending or failed for the current source, and stay in history", async () => {
    const org = await kit.makeOrg();
    const s = await save(org);
    const done = await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: s.siteId, maxChargeUsd: 5 });
    await runSeoJob(db, done.runId);
    const [row] = await db.select().from(seoRuns).where(eq(seoRuns.id, done.runId));
    const base = { orgId: org.orgId, workspaceId: org.a, siteId: s.siteId, kind: "domain" as const, targetDomain: row!.targetDomain, countryIso: "US", languageCode: "en", cacheKey: row!.cacheKey, dataSource: "live" as const, estimateChargeUsd: "0.0700", providerEstimateUsd: "0.054120" };
    const [queued] = await db.insert(seoRuns).values({ ...base, status: "queued", createdAt: new Date(Date.now() + 1000) }).returning({ id: seoRuns.id });
    type G2 = Got & { pending: unknown; failed: unknown };
    const g = await kit.run<G2>(org.manager, "seo.sites.get", { siteId: s.siteId });
    expect(g.pending).toBeNull();
    expect(g.failed).toBeNull();
    expect(g.history.map((h) => h.runId)).toContain(queued!.id);
    await db.update(seoRuns).set({ status: "failed", error: "stale" }).where(eq(seoRuns.id, queued!.id));
    const f = await kit.run<G2>(org.manager, "seo.sites.get", { siteId: s.siteId });
    expect(f.pending).toBeNull();
    expect(f.failed).toBeNull();
    expect(f.history.map((h) => h.runId)).toContain(queued!.id);
    expect(f.latest!.runId).toBe(done.runId);
  });

  it("10. list mode and the domain lookup use a fixed number of queries however many sites there are", async () => {
    const org = await kit.makeOrg();
    const count = async (input: object) => {
      let n = 0;
      const options = sql.options as { debug?: unknown };
      const before = options.debug;
      options.debug = () => n++;
      try {
        await kit.run(org.viewerA, "seo.sites.get", input);
      } finally {
        options.debug = before;
      }
      return n;
    };
    const first = await save(org);
    const r = await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: first.siteId, maxChargeUsd: 5 });
    await runSeoJob(db, r.runId);
    const one = await count({ workspaceId: org.a });
    expect(one).toBeGreaterThan(0); // fail on zero: the spy must see the queries
    for (let i = 0; i < 6; i++) {
      const x = await kit.run<Saved>(org.manager, "seo.sites.save", { workspaceId: org.a, domain: `many${i}.example`, countryIso: "US" });
      const rr = await kit.run<Started>(org.manager, "seo.sites.refresh", { siteId: x.siteId, maxChargeUsd: 5 });
      await runSeoJob(db, rr.runId);
    }
    expect(await count({ workspaceId: org.a })).toBe(one);
    const list = await kit.run<Got>(org.viewerA, "seo.sites.get", { workspaceId: org.a });
    expect(list.sites).toHaveLength(7);
    for (const x of list.sites) expect(x.etv).toBeGreaterThan(0);
    const one1 = await kit.run<Got>(org.viewerA, "seo.sites.get", { workspaceId: org.a, domain: "https://www.Many3.example/x" });
    expect(one1.sites.map((x) => x.domain)).toEqual(["many3.example"]);
    expect((await kit.run<Got>(org.viewerA, "seo.sites.get", { workspaceId: org.a, domain: "nobody.example" })).sites).toEqual([]);
  });
});
