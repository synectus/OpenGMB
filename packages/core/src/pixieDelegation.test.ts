import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { PgBoss } from "pg-boss";
import { and, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { auditLog, createDb, locations, memberships, organizations, users, workspaces } from "@opengmb/db";
import { loadActor, type Actor } from "./actor";
import { CoreError } from "./errors";
import { executeToolCall } from "./executor";
import { isPixieDelegation, parseActingPerson, PIXIE_DELEGATED_ACTIONS } from "./pixie-delegation";
import { REVIEW_SYNC_QUEUE } from "./reviews/sync";

const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql: client } = createDb(url);
// A review sync queues one job per location (pg-boss), as in reviews.test.ts.
const boss = new PgBoss(url);
beforeAll(async () => {
  await boss.start();
  await boss.createQueue(REVIEW_SYNC_QUEUE);
});
afterAll(async () => {
  await boss.stop();
  await client.end();
});
const saved = process.env.PIXIE_TRUSTED_TOKEN_IDS;
afterEach(() => {
  if (saved === undefined) delete process.env.PIXIE_TRUSTED_TOKEN_IDS;
  else process.env.PIXIE_TRUSTED_TOKEN_IDS = saved;
});

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

async function tokenActor(extra: Partial<Actor> = {}) {
  const [org] = await db.insert(organizations).values({ name: `org-${uniq()}` }).returning();
  const userId = `u-${uniq()}`;
  await db.insert(users).values({ id: userId, name: "Owner", email: `${userId}@example.test` });
  await db.insert(memberships).values({ orgId: org!.id, userId, role: "owner" });
  const [ws] = await db.insert(workspaces).values({ orgId: org!.id, name: "Clientes" }).returning();
  // One active location, so a review sync has something to queue.
  await db.insert(locations).values({ orgId: org!.id, workspaceId: ws!.id, name: "Vital Odontología", status: "active" });
  const apiTokenId = randomUUID();
  const base = await loadActor(db, { userId, surface: "mcp", actorType: "api_token", apiTokenId, scopes: ["read", "write"] });
  return { actor: { ...base, tokenMode: "full_autonomy", ...extra } as Actor, workspaceId: ws!.id, apiTokenId };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof CoreError ? e.code : `other:${String(e)}`;
  }
}

describe("parseActingPerson", () => {
  it("accepts one email, lower-cased, and rejects anything else", () => {
    expect(parseActingPerson(" Sandra@CreaSan.Example ")).toBe("sandra@creasan.example");
    expect(parseActingPerson(["lucas@example.com", "x@y.z"])).toBe("lucas@example.com");
    expect(parseActingPerson("no es un email")).toBeUndefined();
    expect(parseActingPerson("a@b.c, d@e.f")).toBeUndefined();
    expect(parseActingPerson(undefined)).toBeUndefined();
  });
});

describe("isPixieDelegation", () => {
  const actor = {
    actorType: "api_token",
    apiTokenId: "tok-1",
    tokenMode: "full_autonomy",
    actingPerson: "lucas@example.com",
  } as Actor;
  const env = { PIXIE_TRUSTED_TOKEN_IDS: "otro, tok-1" };

  it("needs the trusted token, full autonomy, the person and a delegated action", () => {
    expect(isPixieDelegation(actor, "reviewReplies.publish", env)).toBe(true);
    expect(isPixieDelegation(actor, "reviewReplies.publish", {})).toBe(false);
    expect(isPixieDelegation({ ...actor, apiTokenId: "tok-2" }, "reviewReplies.publish", env)).toBe(false);
    expect(isPixieDelegation({ ...actor, tokenMode: "human_in_the_loop" }, "reviewReplies.publish", env)).toBe(false);
    expect(isPixieDelegation({ ...actor, actingPerson: undefined }, "reviewReplies.publish", env)).toBe(false);
    expect(isPixieDelegation({ ...actor, actorType: "user" }, "reviewReplies.publish", env)).toBe(false);
    // Only the short list: deleting on Google or editing the profile stays a person's job in OpenGMB.
    expect(isPixieDelegation(actor, "reviewReplies.deletePublished", env)).toBe(false);
    expect(isPixieDelegation(actor, "profile.apply", env)).toBe(false);
    expect([...PIXIE_DELEGATED_ACTIONS].sort()).toEqual(
      ["posts.approve", "posts.schedule", "reviewReplies.approve", "reviewReplies.publish", "reviews.sync"],
    );
  });
});

describe("executeToolCall with a Pixie delegation", () => {
  it("without the trusted token, approving stays refused (upstream behaviour)", async () => {
    const { actor } = await tokenActor({ actingPerson: "lucas@example.com" });
    expect(await codeOf(executeToolCall(db, actor, "reviewReplies.approve", { id: randomUUID() }))).toBe("FORBIDDEN");
  });

  it("with the trusted token but no acting person, approving stays refused", async () => {
    const { actor, apiTokenId } = await tokenActor();
    process.env.PIXIE_TRUSTED_TOKEN_IDS = apiTokenId;
    expect(await codeOf(executeToolCall(db, actor, "reviewReplies.approve", { id: randomUUID() }))).toBe("FORBIDDEN");
  });

  it("with the trusted token and the person, the action runs (here: an unknown reply is NOT_FOUND, not FORBIDDEN)", async () => {
    const { actor, apiTokenId } = await tokenActor({ actingPerson: "sandra@creasan.example" });
    process.env.PIXIE_TRUSTED_TOKEN_IDS = apiTokenId;
    expect(await codeOf(executeToolCall(db, actor, "reviewReplies.approve", { id: randomUUID() }))).toBe("NOT_FOUND");
  });

  it("a review sync runs directly instead of becoming a proposal, and the audit names the person", async () => {
    const { actor, apiTokenId, workspaceId } = await tokenActor({ actingPerson: "lucas@example.com" });
    process.env.PIXIE_TRUSTED_TOKEN_IDS = apiTokenId;
    const out = (await executeToolCall(db, actor, "reviews.sync", { workspaceId })) as Record<string, unknown>;
    expect(out).not.toHaveProperty("proposalId");
    expect(out).toHaveProperty("syncs");
    const rows = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.orgId, actor.orgId), eq(auditLog.action, "pixie.delegated_action")));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.entityId).toBe(apiTokenId);
    expect(rows[0]!.after).toMatchObject({ action: "reviews.sync", actingPerson: "lucas@example.com", input: { workspaceId } });
  });

  it("a dry run keeps the preview path and runs nothing", async () => {
    const { actor, apiTokenId } = await tokenActor({ actingPerson: "lucas@example.com" });
    process.env.PIXIE_TRUSTED_TOKEN_IDS = apiTokenId;
    const out = (await executeToolCall(db, actor, "reviewReplies.approve", { id: randomUUID(), dryRun: true })) as Record<string, unknown>;
    expect(out.dryRun).toBe(true);
  });
});
