import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { createDb, gridRuns, siteRankChecks } from "@opengmb/db";
import { SEO_RANK } from "./config/seo";
import { MockGoogleClient } from "./google/mock-client";
import { queueReady } from "./jobs";
import { codeOf, makeKit } from "./testkit";

// SEO7 queue gate. The readiness check is mocked to "no queue yet", so the real site-rank queue is never deleted: test files run in
// parallel against one database and any other file that checks a site tracker needs that queue the whole time.
vi.mock("./jobs", async (orig) => ({ ...(await orig<typeof import("./jobs")>()), queueReady: vi.fn(async () => false) }));
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
const kit = makeKit(db, new MockGoogleClient());
const boss = new PgBoss(url);
beforeAll(async () => {
  // The real queue exists (createQueue is idempotent), so the refusal below can only come from the mocked readiness check.
  await boss.start();
  await boss.createQueue(SEO_RANK.queue);
});
afterAll(async () => {
  await boss.stop();
  await kit.deactivateAll();
  await sql.end();
});

describe("SEO7 queue gate", () => {
  it("without the site-rank queue 'check now' is refused with a plain message, and nothing is written for this organization", async () => {
    const org = await kit.makeOrg();
    const site = await kit.run<{ siteId: string }>(org.manager, "seo.sites.save", { workspaceId: org.a, domain: "gate-queue.example", countryIso: "US" });
    await kit.run(org.manager, "seo.rank.save", { siteId: site.siteId, keywords: ["gate keyword one", "gate keyword two"], maxChargeUsd: 5 });
    const e = await kit.run(org.manager, "seo.rank.check", { siteId: site.siteId, maxChargeUsd: 5 }).catch((x: Error) => x);
    expect(e).toBeInstanceOf(Error);
    expect(await codeOf(Promise.reject(e))).toBe("RATE_LIMITED");
    expect((e as Error).message).toMatch(/starting up/);
    // The mock was applied: the action asked for this queue.
    expect(vi.mocked(queueReady).mock.calls.map((c) => c[1])).toEqual([SEO_RANK.queue]);
    expect(await db.select().from(siteRankChecks).where(eq(siteRankChecks.orgId, org.orgId))).toHaveLength(0);
    expect(await db.select().from(gridRuns).where(eq(gridRuns.orgId, org.orgId))).toHaveLength(0);
  });
});
