import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { createDb, seoRuns } from "@opengmb/db";
import { MockGoogleClient } from "./google/mock-client";
import { queueReady } from "./jobs";
import { SEO_COMPETITOR_QUEUE } from "./seo/runs/run";
import { codeOf, makeKit } from "./testkit";

// SEO6 queue gate. The readiness check is mocked to "no queue yet", so the real competitor queue is never deleted: test files run in
// parallel against one database and any other file that runs `seo.competitors.run` needs that queue the whole time.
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
  await boss.createQueue(SEO_COMPETITOR_QUEUE);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await boss.stop();
  await kit.deactivateAll();
  await sql.end();
});

describe("SEO6 queue gate", () => {
  it("without the competitor queue the run is refused with a plain message, and nothing is reserved or written for this organization", async () => {
    vi.stubEnv("DATAFORSEO_LOGIN", "login");
    vi.stubEnv("DATAFORSEO_PASSWORD", "password");
    vi.stubEnv("DFS_PLATFORM_DAILY_CAP_USD", "1000000000");
    try {
      const org = await kit.makeOrg();
      const site = await kit.run<{ siteId: string }>(org.manager, "seo.sites.save", { workspaceId: org.a, domain: "gate-queue.example", countryIso: "US" });
      await kit.run(org.manager, "seo.competitors.update", { siteId: site.siteId, add: ["rival-one.example", "rival-two.example"] });
      for (const kind of ["gap", "suggest"] as const) {
        const e = await kit.run(org.manager, "seo.competitors.run", { siteId: site.siteId, kind, maxChargeUsd: 5 }).catch((x: Error) => x);
        expect(e, `${kind} must be refused`).toBeInstanceOf(Error);
        expect(await codeOf(Promise.reject(e))).toBe("RATE_LIMITED");
        expect((e as Error).message).toMatch(/starting up/);
      }
      // The mock was applied: the action asked for this queue once per kind.
      expect(vi.mocked(queueReady).mock.calls.map((c) => c[1])).toEqual([SEO_COMPETITOR_QUEUE, SEO_COMPETITOR_QUEUE]);
      // No run row means no reservation: a reservation is a spend row that a run points at (spend_id).
      expect(await db.select().from(seoRuns).where(eq(seoRuns.orgId, org.orgId))).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
