import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { createDb, dfsGeoLocations, seoRuns } from "@opengmb/db";
import type { Actor } from "./actor";
import { executeToolCall } from "./executor";
import { serpEstimateUsd } from "./seo/runs/estimate";
import { MockGoogleClient } from "./google/mock-client";
import { SEO_RUNS_QUEUE, runSeoJob } from "./seo/runs/run";
import { codeOf, makeKit } from "./testkit";

// SEO2: the Google results view: price, check, read, repeat. No live calls.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
const kit = makeKit(db, new MockGoogleClient());
const boss = new PgBoss(url);
const CITY = "Austin,Texas,United States";
beforeAll(async () => {
  await boss.start();
  await boss.createQueue(SEO_RUNS_QUEUE);
  await db.insert(dfsGeoLocations).values({ countryIso: "US", locationCode: 1026201, locationName: CITY, locationType: "City", fetchedAt: new Date() }).onConflictDoNothing();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await boss.stop();
  await kit.deactivateAll();
  await sql.end();
});

type Quote = { chargedUsd: number; providerUsd: number; cached: boolean; source: string; byo: boolean };
type Run = { id: string; status: string; keyword: string; chargedUsd: number | null; result: { items: { kind: string; rank: number }[]; own: { localPackRank: number | null; organicRank: number | null } | null } | null };
type Got = { run: Run | null; history: Run[]; quote: Quote | null };
type Started = { runId: string; status: string; cached: boolean; chargedUsd: number };
const base = (ws: string, extra: object = {}) => ({ workspaceId: ws, keyword: "plumber", countryIso: "US", ...extra });

describe("SEO2 Google results", () => {
  it("1. quote: whole cents for a live source (stubbed env); a client viewer gets no price", async () => {
    vi.stubEnv("DATAFORSEO_LOGIN", "login");
    vi.stubEnv("DATAFORSEO_PASSWORD", "password");
    vi.stubEnv("DFS_PLATFORM_DAILY_CAP_USD", "1000000000"); // the platform cap counts today's spend of every file on the shared test database
    try {
      const org = await kit.makeOrg();
      const g = await kit.run<Got>(org.manager, "seo.serp.get", { workspaceId: org.a, quote: { keyword: "plumber", countryIso: "US" } });
      expect(g.quote).toMatchObject({ source: "live", chargedUsd: 0.01, cached: false });
      const v = await kit.run<Got>(org.viewerA, "seo.serp.get", { workspaceId: org.a, quote: { keyword: "plumber", countryIso: "US" } });
      expect(v.quote).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("2. check is queued, the job finishes it, get { runId } returns the map pack, 10 organic results and the own position", async () => {
    const org = await kit.makeOrg();
    const loc = await org.mkLoc(org.a, { title: "Acme Plumbing", centerLat: 30.27, centerLng: -97.74 });
    const q = (await kit.run<Got>(org.manager, "seo.serp.get", { workspaceId: org.a, quote: { keyword: "plumber", countryIso: "US", locationId: loc.row.id } })).quote!;
    const s = await kit.run<Started>(org.manager, "seo.serp.check", base(org.a, { locationId: loc.row.id, targetDomain: "acmeplumbing.example", maxChargeUsd: q.chargedUsd }));
    expect(s).toMatchObject({ status: "queued", cached: false });
    const [row] = await db.select().from(seoRuns).where(eq(seoRuns.id, s.runId));
    expect(row).toMatchObject({ kind: "serp", targetName: "Acme Plumbing", targetDomain: "acmeplumbing.example", byo: false });
    expect(await runSeoJob(db, s.runId)).toEqual({ outcome: "done" });
    const g = await kit.run<Got>(org.manager, "seo.serp.get", { runId: s.runId });
    expect(g.run!.result!.items.filter((i) => i.kind === "local_pack")).toHaveLength(3);
    expect(g.run!.result!.items.filter((i) => i.kind === "organic")).toHaveLength(10);
    expect(g.run!.result!.own!.localPackRank).not.toBeNull();
    const v = await kit.run<Got>(org.viewerA, "seo.serp.get", { runId: s.runId });
    expect(v.run!.chargedUsd).toBeNull();
    expect(v.run!.result!.items).toHaveLength(13);
    const hist = await kit.run<Got>(org.manager, "seo.serp.get", { workspaceId: org.a });
    expect(hist.history.map((h) => h.id)).toEqual([s.runId]);
  });

  it("3. a repeat within 24 hours is the stored run at $0; another keyword is a new run; maxChargeUsd below the price is refused", async () => {
    const org = await kit.makeOrg();
    const q = (await kit.run<Got>(org.manager, "seo.serp.get", { workspaceId: org.a, quote: { keyword: "plumber", countryIso: "US" } })).quote!;
    const low = await kit.run(org.manager, "seo.serp.check", base(org.a, { maxChargeUsd: q.chargedUsd - 0.01 })).catch((e: Error) => e.message);
    expect(low).toMatch(/The price is now \$/);
    const first = await kit.run<Started>(org.manager, "seo.serp.check", base(org.a, { maxChargeUsd: q.chargedUsd }));
    expect((await kit.run<Started>(org.manager, "seo.serp.check", base(org.a, { maxChargeUsd: 0 })))).toMatchObject({ runId: first.runId, cached: true, chargedUsd: 0 });
    await runSeoJob(db, first.runId);
    expect((await kit.run<Started>(org.manager, "seo.serp.check", base(org.a, { keyword: "  Plumber ", maxChargeUsd: 0 })))).toMatchObject({ runId: first.runId, cached: true, chargedUsd: 0 });
    const g = await kit.run<Got>(org.manager, "seo.serp.get", { workspaceId: org.a, quote: { keyword: "plumber", countryIso: "US" } });
    expect(g.quote).toMatchObject({ cached: true, chargedUsd: 0 });
    const other = await kit.run<Started>(org.manager, "seo.serp.check", base(org.a, { keyword: "roofer", maxChargeUsd: q.chargedUsd }));
    expect(other.cached).toBe(false);
    // 25 hours later the stored result no longer makes a repeat free.
    await db.update(seoRuns).set({ createdAt: new Date(Date.now() - 25 * 3_600_000) }).where(eq(seoRuns.id, first.runId));
    expect((await kit.run<Started>(org.manager, "seo.serp.check", base(org.a, { maxChargeUsd: q.chargedUsd }))).cached).toBe(false);
  });

  it("3b. FX3: a result stored under the key of the older parser is never served again; the same request is a new priced run", async () => {
    const org = await kit.makeOrg();
    const q = (await kit.run<Got>(org.manager, "seo.serp.get", { workspaceId: org.a, quote: { keyword: "plumber", countryIso: "US" } })).quote!;
    const first = await kit.run<Started>(org.manager, "seo.serp.check", base(org.a, { maxChargeUsd: q.chargedUsd }));
    await runSeoJob(db, first.runId);
    expect((await kit.run<Started>(org.manager, "seo.serp.check", base(org.a, { maxChargeUsd: 0 }))).runId).toBe(first.runId); // same parser: free repeat
    // The key as it was before the parser version segment existed.
    const [row] = await db.select({ key: seoRuns.cacheKey }).from(seoRuns).where(eq(seoRuns.id, first.runId));
    const old = row!.key!.replace(/^serp\|v\d+\|/, "serp|");
    expect(old).not.toBe(row!.key);
    await db.update(seoRuns).set({ cacheKey: old }).where(eq(seoRuns.id, first.runId));
    const again = await kit.run<Started>(org.manager, "seo.serp.check", base(org.a, { maxChargeUsd: q.chargedUsd }));
    expect(again.cached).toBe(false);
    expect(again.runId).not.toBe(first.runId);
    expect(again.status).toBe("queued");
  });

  it("3c. FX3: a redirect link stored by the older parser is not returned as a page", async () => {
    const org = await kit.makeOrg();
    const q = (await kit.run<Got>(org.manager, "seo.serp.get", { workspaceId: org.a, quote: { keyword: "plumber", countryIso: "US" } })).quote!;
    const s = await kit.run<Started>(org.manager, "seo.serp.check", base(org.a, { targetDomain: "acme.example", maxChargeUsd: q.chargedUsd }));
    await runSeoJob(db, s.runId);
    const [row] = await db.select().from(seoRuns).where(eq(seoRuns.id, s.runId));
    const r = row!.result as { items: { kind?: string; url?: string | null }[]; own: { organicUrl: string | null } | null };
    const wrapped = "https://www.google.com/goto?url=CAES";
    r.items[r.items.length - 1]!.url = wrapped;
    r.own = { ...(r.own ?? {}), localPackRank: null, organicRank: 1, organicUrl: wrapped } as never;
    await db.update(seoRuns).set({ result: r }).where(eq(seoRuns.id, s.runId));
    const g = await kit.run<Got>(org.manager, "seo.serp.get", { runId: s.runId });
    expect(JSON.stringify(g.run!.result)).not.toContain("goto");
    expect(g.run!.result!.own).toMatchObject({ organicRank: 1, organicUrl: null });
  });

  it("3d. FX4: the price shown, the reservation and the run's provider estimate are the same two pages ($0.002 x 2)", async () => {
    vi.stubEnv("DATAFORSEO_LOGIN", "login");
    vi.stubEnv("DATAFORSEO_PASSWORD", "password");
    vi.stubEnv("DFS_PLATFORM_DAILY_CAP_USD", "1000000000"); // the platform cap counts today's spend of every file on the shared test database
    try {
      const org = await kit.makeOrg();
      const q = (await kit.run<Got>(org.manager, "seo.serp.get", { workspaceId: org.a, quote: { keyword: "plumber", countryIso: "US" } })).quote!;
      expect(q.providerUsd).toBeCloseTo(serpEstimateUsd(), 8);
      expect(q.providerUsd).toBeCloseTo(0.004, 8);
      expect(await kit.run(org.manager, "seo.serp.check", base(org.a, { maxChargeUsd: q.chargedUsd - 0.01 })).catch((e: Error) => e.message)).toMatch(/The price is now \$/);
      const s = await kit.run<Started>(org.manager, "seo.serp.check", base(org.a, { maxChargeUsd: q.chargedUsd }));
      const [row] = await db.select().from(seoRuns).where(eq(seoRuns.id, s.runId));
      expect(Number(row!.providerEstimateUsd)).toBeCloseTo(q.providerUsd, 6);
      expect(Number(row!.estimateChargeUsd)).toBeCloseTo(q.chargedUsd, 4);
      expect(s.chargedUsd).toBeCloseTo(q.chargedUsd, 4);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("4. a location of another workspace is NOT_FOUND; a location with no map centre is refused for the price and for the check, and nothing is queued", async () => {
    const org = await kit.makeOrg();
    const other = await org.mkLoc(org.b, { centerLat: 30.27, centerLng: -97.74 });
    expect(await codeOf(kit.run(org.manager, "seo.serp.check", base(org.a, { locationId: other.row.id, maxChargeUsd: 5 })))).toBe("NOT_FOUND");
    const bare = await org.mkLoc(org.a, { centerLat: null, centerLng: null });
    const q = await kit.run(org.manager, "seo.serp.get", { workspaceId: org.a, quote: { keyword: "plumber", countryIso: "US", locationId: bare.row.id } }).catch((e: Error) => e.message);
    expect(q).toMatch(/no map centre yet/);
    const c = await kit.run(org.manager, "seo.serp.check", base(org.a, { locationId: bare.row.id, maxChargeUsd: 5 })).catch((e: Error) => e.message);
    expect(c).toMatch(/no map centre yet/);
    expect(await db.select().from(seoRuns).where(eq(seoRuns.workspaceId, org.a))).toHaveLength(0);
  });

  it("4b. the run stores the place it will search: around the location, or the whole country; the quote and the history say the same", async () => {
    const org = await kit.makeOrg();
    const loc = await org.mkLoc(org.a, { title: "Acme Plumbing", centerLat: 30.27, centerLng: -97.74 });
    const around = await kit.run<Started>(org.manager, "seo.serp.check", base(org.a, { locationId: loc.row.id, maxChargeUsd: 5 }));
    const whole = await kit.run<Started>(org.manager, "seo.serp.check", base(org.a, { keyword: "roofer", maxChargeUsd: 5 }));
    await runSeoJob(db, around.runId);
    await runSeoJob(db, whole.runId);
    const a = await kit.run<{ run: { searched: { kind: string; locationName: string | null } } }>(org.manager, "seo.serp.get", { runId: around.runId });
    const w = await kit.run<{ run: { searched: { kind: string; countryIso: string | null } } }>(org.manager, "seo.serp.get", { runId: whole.runId });
    expect(a.run.searched).toMatchObject({ kind: "location", locationName: "Acme Plumbing" });
    expect(w.run.searched).toMatchObject({ kind: "country", countryIso: "US" });
    const hist = await kit.run<{ history: { id: string; searched: { kind: string } | null }[]; quotePlace: { kind: string } | null }>(org.manager, "seo.serp.get", { workspaceId: org.a, quote: { keyword: "plumber", countryIso: "US" } });
    expect(Object.fromEntries(hist.history.map((h) => [h.id, h.searched?.kind]))).toEqual({ [around.runId]: "location", [whole.runId]: "country" });
    expect(hist.quotePlace).toMatchObject({ kind: "country" });
  });

  it("4c. two identical checks at once create one run (advisory lock)", async () => {
    const org = await kit.makeOrg();
    const [a, b] = await Promise.all([
      kit.run<Started>(org.manager, "seo.serp.check", base(org.a, { keyword: "electrician", maxChargeUsd: 5 })),
      kit.run<Started>(org.manager, "seo.serp.check", base(org.a, { keyword: "electrician", maxChargeUsd: 5 })),
    ]);
    expect(a.runId).toBe(b.runId);
    expect([a.cached, b.cached].sort()).toEqual([false, true]);
    expect(await db.select().from(seoRuns).where(eq(seoRuns.workspaceId, org.a))).toHaveLength(1);
  });

  it("5. a client viewer cannot check; another org's run is NOT_FOUND", async () => {
    const org = await kit.makeOrg();
    const other = await kit.makeOrg();
    expect(await codeOf(kit.run(org.viewerA, "seo.serp.check", base(org.a, { maxChargeUsd: 5 })))).toBe("FORBIDDEN");
    const s = await kit.run<Started>(other.manager, "seo.serp.check", base(other.a, { maxChargeUsd: 5 }));
    expect(await codeOf(kit.run(org.manager, "seo.serp.get", { runId: s.runId }))).toBe("NOT_FOUND");
  });

  it("7. an organization with its own DataForSEO key on a server with none: live, billed by DataForSEO, nothing charged here", async () => {
    const org = await kit.makeOrg();
    await kit.run(org.owner, "geogrid.byoKey.set", { login: `own-${Math.random().toString(36).slice(2, 8)}@example.com`, password: "pw-SECRET-1234" });
    const g = await kit.run<Got>(org.manager, "seo.serp.get", { workspaceId: org.a, quote: { keyword: "plumber", countryIso: "US" } });
    expect(g.quote).toMatchObject({ source: "live", byo: true, chargedUsd: 0 });
    const s = await kit.run<Started>(org.manager, "seo.serp.check", base(org.a, { maxChargeUsd: 0 }));
    const [row] = await db.select().from(seoRuns).where(eq(seoRuns.id, s.runId));
    expect(row).toMatchObject({ byo: true, dataSource: "live", spendId: null });
    expect(Number(row!.estimateChargeUsd)).toBe(0);
  });

  it("6. over MCP the check is a proposal whose preview names the price (or free in fixture mode)", async () => {
    const org = await kit.makeOrg();
    const made = (await kit.run<{ apiToken: { id: string } }>(org.owner, "apiTokens.create", { name: "serp" })).apiToken;
    const agent: Actor = { ...org.owner, surface: "mcp", actorType: "api_token", apiTokenId: made.id, scopes: ["read", "write"] };
    const out = (await executeToolCall(db, agent, "seo.serp.check", base(org.a, { maxChargeUsd: 5 }))) as { preview?: { summary: string } };
    expect(out.preview?.summary).toMatch(/Google results for "plumber"/);
    expect(out.preview?.summary).toMatch(/free in fixture mode/);
    expect(out.preview?.summary).toMatch(/US, the whole country/);
    expect(await db.select().from(seoRuns).where(eq(seoRuns.workspaceId, org.a))).toHaveLength(0);
  });
});
