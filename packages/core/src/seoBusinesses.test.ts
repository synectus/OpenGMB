import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, platformDfsSpend, seoRuns } from "@opengmb/db";
import { SEO_BUSINESSES } from "./config/seo";
import { MockGoogleClient } from "./google/mock-client";
import { DfsAccountError } from "./geogrid/drivers/errors";
import { fixtureKeywordTransport, type MapsListing, type SeoRunTransport } from "./seo/keywords/transport";
import { codeOf, makeKit } from "./testkit";

// SEO18: the business finder. The provider is mocked: no network, no key.
const mocks = vi.hoisted(() => ({ mapsLive: vi.fn() }));
vi.mock("./seo/businesses/transport", async () => {
  const { fixtureKeywordTransport: fixture } = await import("./seo/keywords/transport");
  return {
    businessTransport: async (_db: unknown, _org: string, p: { source: string }): Promise<SeoRunTransport> =>
      p.source === "fixture" ? fixture() : ({ ...fixture(), fixture: false, mapsLive: mocks.mapsLive } as SeoRunTransport),
  };
});

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
const kit = makeKit(db, new MockGoogleClient());
afterAll(async () => {
  vi.unstubAllEnvs();
  await kit.deactivateAll();
  await sql.end();
});

type Biz = { name: string; placeId: string; address: string | null; rating: number | null; lat: number; lng: number };
type Found = { runId: string; cached: boolean; chargedUsd: number; dataSource: string; businesses: Biz[] };
type Got = { run: { id: string; chargedUsd: number | null; businesses: Biz[] } | null; history: { id: string }[]; quote: { chargedUsd: number; providerUsd: number; cached: boolean; source: string } | null };
const base = (ws: string, extra: object = {}) => ({ workspaceId: ws, keyword: "dentist", centerLat: 30.2672, centerLng: -97.7431, ...extra });
const listing = (n: number): MapsListing => ({ title: `Dentist ${n}`, place_id: `ChIJ00000000000${n}`, address: `${n} Main St`, category: "Dentist", latitude: 30.27, longitude: -97.74, rating: { value: 4.5, votes_count: 10 } });
const live = () => {
  vi.stubEnv("DATAFORSEO_LOGIN", "login");
  vi.stubEnv("DATAFORSEO_PASSWORD", "password");
  vi.stubEnv("DFS_PLATFORM_DAILY_CAP_USD", "1000000000"); // the platform cap counts today's spend of every file on the shared test database
};
beforeEach(() => {
  mocks.mapsLive.mockReset();
  vi.unstubAllEnvs();
});

describe("SEO18 business finder", () => {
  it("1. without a key it lists sample businesses with place ids at $0, stores them, and a repeat reopens the stored search", async () => {
    const org = await kit.makeOrg();
    const f = await kit.run<Found>(org.manager, "seo.businesses.search", base(org.a, { maxChargeUsd: 1 }));
    expect(f).toMatchObject({ cached: false, chargedUsd: 0, dataSource: "fixture" });
    expect(f.businesses.length).toBeGreaterThan(0);
    for (const b of f.businesses) expect(b.placeId).toMatch(/^[A-Za-z0-9_-]{10,300}$/);
    const g = await kit.run<Got>(org.manager, "seo.businesses.get", { runId: f.runId });
    expect(g.run!.businesses).toEqual(f.businesses);
    const again = await kit.run<Found>(org.manager, "seo.businesses.search", base(org.a, { keyword: "  Dentist ", maxChargeUsd: 0 }));
    expect(again).toMatchObject({ cached: true, runId: f.runId, chargedUsd: 0 });
    const h = await kit.run<Got>(org.manager, "seo.businesses.get", { workspaceId: org.a });
    expect(h.history.map((x) => x.id)).toEqual([f.runId]);
    expect(mocks.mapsLive).not.toHaveBeenCalled();
  });

  it("2. live: the price is shown first (one Maps page, whole cents), a lower ceiling is refused, and the charge never exceeds the price shown", async () => {
    live();
    mocks.mapsLive.mockResolvedValue({ items: [listing(1), listing(2)], costUsd: 0.002 });
    const org = await kit.makeOrg();
    const q = (await kit.run<Got>(org.manager, "seo.businesses.get", { workspaceId: org.a, quote: { keyword: "dentist", centerLat: 30.2672, centerLng: -97.7431 } })).quote!;
    expect(q).toMatchObject({ source: "live", cached: false, providerUsd: 0.002 });
    expect(q.chargedUsd).toBe(0.01);
    expect(await kit.run(org.manager, "seo.businesses.search", base(org.a, { maxChargeUsd: q.chargedUsd - 0.01 })).catch((e: Error) => e.message)).toMatch(/The price is now \$/);
    expect(mocks.mapsLive).not.toHaveBeenCalled();
    // The provider asks for more than we priced: the charge stops at the price shown.
    mocks.mapsLive.mockResolvedValue({ items: [listing(1), listing(2)], costUsd: 0.5 });
    const f = await kit.run<Found>(org.manager, "seo.businesses.search", base(org.a, { maxChargeUsd: q.chargedUsd }));
    expect(f.businesses).toHaveLength(2);
    expect(f.chargedUsd).toBe(q.chargedUsd);
    expect(mocks.mapsLive).toHaveBeenCalledWith(expect.objectContaining({ keyword: "dentist", lat: 30.2672, lng: -97.7431, depth: 20 }));
    const [row] = await db.select().from(seoRuns).where(eq(seoRuns.id, f.runId));
    expect(row).toMatchObject({ kind: "business_search", dataSource: "live", status: "done", byo: false });
    expect(Number(row!.chargedUsd)).toBe(q.chargedUsd);
    const [spend] = await db.select().from(platformDfsSpend).where(eq(platformDfsSpend.id, row!.spendId!));
    expect(spend).toMatchObject({ kind: "seo_businesses" });
    // A repeat is free and the quote says so.
    const g = await kit.run<Got>(org.manager, "seo.businesses.get", { workspaceId: org.a, quote: { keyword: "dentist", centerLat: 30.2672, centerLng: -97.7431 } });
    expect(g.quote).toMatchObject({ cached: true, chargedUsd: 0 });
    expect(await kit.run<Found>(org.manager, "seo.businesses.search", base(org.a, { maxChargeUsd: 0 }))).toMatchObject({ cached: true, chargedUsd: 0, runId: f.runId });
    expect(mocks.mapsLive).toHaveBeenCalledTimes(1);
  });

  it("3. a provider error leaves a failed run, no charge and a platform spend of $0; an empty answer is stored at $0, reopened free for an hour, then asked again", async () => {
    live();
    const org = await kit.makeOrg();
    mocks.mapsLive.mockRejectedValueOnce(new DfsAccountError(40200, "payment required"));
    const err = await kit.run(org.manager, "seo.businesses.search", base(org.a, { maxChargeUsd: 1 })).catch((e: unknown) => e);
    expect((err as { code: string }).code).toBe("NOT_CONFIGURED");
    expect((err as Error).message).toMatch(/not charged/i);
    const [failed] = await db.select().from(seoRuns).where(eq(seoRuns.workspaceId, org.a));
    expect(failed).toMatchObject({ status: "failed", chargedUsd: "0.0000", providerCostUsd: "0.000000" });
    const [failedSpend] = await db.select().from(platformDfsSpend).where(eq(platformDfsSpend.id, failed!.spendId!));
    expect(Number(failedSpend!.costUsd)).toBe(0);
    mocks.mapsLive.mockResolvedValue({ items: [{ title: "No place id", latitude: 1, longitude: 1 }], costUsd: 0.002 });
    const empty = await kit.run<Found>(org.manager, "seo.businesses.search", base(org.a, { maxChargeUsd: 1 }));
    expect(empty).toMatchObject({ cached: false, chargedUsd: 0, businesses: [] });
    const [row] = await db.select().from(seoRuns).where(eq(seoRuns.id, empty.runId));
    expect(row).toMatchObject({ note: "empty", chargedUsd: "0.0000", status: "done" });
    const [spend] = await db.select().from(platformDfsSpend).where(eq(platformDfsSpend.id, row!.spendId!));
    expect(Number(spend!.costUsd)).toBe(0.002); // what the provider billed us is recorded
    expect(await kit.run<Found>(org.manager, "seo.businesses.search", base(org.a, { maxChargeUsd: 0 }))).toMatchObject({ cached: true, runId: empty.runId, chargedUsd: 0, businesses: [] });
    expect(mocks.mapsLive).toHaveBeenCalledTimes(2);
    await db.update(seoRuns).set({ createdAt: new Date(Date.now() - 2 * 3_600_000) }).where(eq(seoRuns.id, empty.runId));
    mocks.mapsLive.mockResolvedValue({ items: [listing(1)], costUsd: 0.002 });
    const next = await kit.run<Found>(org.manager, "seo.businesses.search", base(org.a, { maxChargeUsd: 1 }));
    expect(next.cached).toBe(false);
    expect(next.businesses).toHaveLength(1);
  });

  it("3b. the provider is called outside any transaction (no money lock is held), with the finder's own timeout", async () => {
    live();
    const org = await kit.makeOrg();
    let reservedWhileCalling = 0;
    mocks.mapsLive.mockImplementation(async () => {
      // Seen from another connection: the 'running' row is already committed, so the reservation is visible and no lock blocks this read.
      reservedWhileCalling = (await db.select().from(seoRuns).where(eq(seoRuns.workspaceId, org.a))).filter((r) => r.status === "running").length;
      return { items: [listing(1)], costUsd: 0.002 };
    });
    await kit.run(org.manager, "seo.businesses.search", base(org.a, { maxChargeUsd: 1 }));
    expect(reservedWhileCalling).toBe(1);
    expect(mocks.mapsLive).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: SEO_BUSINESSES.timeoutMs }));
  });

  it("3c. two identical searches at once buy and reserve once", async () => {
    live();
    const org = await kit.makeOrg();
    mocks.mapsLive.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 300));
      return { items: [listing(1)], costUsd: 0.002 };
    });
    const input = base(org.a, { maxChargeUsd: 1 });
    const both = await Promise.allSettled([kit.run<Found>(org.manager, "seo.businesses.search", input), kit.run<Found>(org.manager, "seo.businesses.search", input)]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((both.find((r) => r.status === "rejected") as PromiseRejectedResult).reason.message).toMatch(/already running/);
    expect(mocks.mapsLive).toHaveBeenCalledTimes(1);
    expect(await db.select().from(seoRuns).where(eq(seoRuns.workspaceId, org.a))).toHaveLength(1);
  });

  it("4. roles: a viewer reads stored searches without prices and cannot search; bad input is refused", async () => {
    const org = await kit.makeOrg();
    const f = await kit.run<Found>(org.manager, "seo.businesses.search", base(org.a, { maxChargeUsd: 1 }));
    const v = await kit.run<Got>(org.viewerA, "seo.businesses.get", { runId: f.runId });
    expect(v.run!.chargedUsd).toBeNull();
    expect(await codeOf(kit.run(org.viewerA, "seo.businesses.search", base(org.a, { maxChargeUsd: 0 })))).toBe("FORBIDDEN");
    expect(await codeOf(kit.run(org.manager, "seo.businesses.search", base(org.a, { centerLat: 91, maxChargeUsd: 0 })))).toBe("INVALID_INPUT");
    expect(fixtureKeywordTransport().fixture).toBe(true);
  });
});
