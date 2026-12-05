import { describe, expect, it, vi } from "vitest";
import type { Db } from "@opengmb/db";

// N7: in the community edition (no status page) neither writer, the Google counter nor the prune touches the database.
vi.mock("../edition", () => ({ EDITION: "community", isCommunity: () => true }));
const { flushGoogleOutcomes, pruneStatusSamples, recordGoogleOutcome, recordStatusSample } = await import("./samples");

const touched: string[] = [];
const db = new Proxy({}, { get: (_t, p) => { touched.push(String(p)); throw new Error("must not be used"); } }) as unknown as Db;

describe("community edition", () => {
  it("records, counts and prunes nothing", async () => {
    process.env.GOOGLE_BUSINESS_API_MODE = "live";
    try {
      await recordStatusSample(db, { web: 0, worker: 0, database: 0 });
      recordGoogleOutcome(db, "failed");
      await flushGoogleOutcomes(db);
      expect(await pruneStatusSamples(db)).toBe(0);
    } finally {
      delete process.env.GOOGLE_BUSINESS_API_MODE;
    }
    expect(touched).toEqual([]);
  });
});
