import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgBoss } from "pg-boss";
import { createDb } from "@opengmb/db";
import { enqueueJob, queueReady } from "./jobs";
import { SEO_COMPETITOR_QUEUE } from "./seo/runs/run";

const url = process.env.DATABASE_URL_TEST!;
const { db, sql } = createDb(url);
const boss = new PgBoss(url);
const Q = "core-jobs-test";
beforeAll(async () => {
  await boss.start();
  await boss.createQueue(Q);
});
afterAll(async () => {
  await boss.stop();
  await sql.end();
});
const count = async (tag: string) =>
  (
    await sql<
      { id: string }[]
    >`select id from pgboss.job where name = ${Q} and data->>'tag' = ${tag}`
  ).length;

describe("enqueueJob", () => {
  it("commits with the transaction and rolls back with it", async () => {
    const ok = `ok-${Date.now()}`;
    const bad = `bad-${Date.now()}`;
    await db.transaction((tx) => enqueueJob(tx, Q, { tag: ok }));
    await expect(
      db.transaction(async (tx) => {
        await enqueueJob(tx, Q, { tag: bad });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await count(ok)).toBe(1);
    expect(await count(bad)).toBe(0);
  });
});

describe("queueReady", () => {
  it("is false for a queue that does not exist and true once it does; send to a missing queue throws", async () => {
    expect(await db.transaction((tx) => queueReady(tx, "no-such-queue"))).toBe(false);
    await expect(db.transaction((tx) => enqueueJob(tx, "no-such-queue", {}))).rejects.toThrow();
    expect(await db.transaction((tx) => queueReady(tx, Q))).toBe(true);
    await boss.createQueue(SEO_COMPETITOR_QUEUE);
    expect(await db.transaction((tx) => queueReady(tx, SEO_COMPETITOR_QUEUE))).toBe(true);
  });
});
