import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, like } from "drizzle-orm";
import { createDb, limitCounters, monitorState } from "@opengmb/db";
import { AI_MODELS } from "../config/ai-models";
import { AI_HEALTH } from "../config/monitoring";
import { setAiTestOverrides, type AiModel } from "../ai/model";
import { costMicroUsd } from "../ai/money";
import { platformSpentMicroUsd } from "../ai/usage";
import { setEmailSender } from "../email";
import * as counters from "../limits/counters";
import { readCounter } from "../limits/counters";
import { cheapestModel, runAiHealthCheck, runAiHealthJob } from "./ai-health";
import { configureProviderEvents, flushProviderEvents } from "./provider-failures";

const { db, sql } = createDb(process.env.DATABASE_URL_TEST!);
afterAll(() => sql.end());

// A far-future month, so the health counter never touches the month other cap-check tests read.
const MONTH = "3026-09";
const DAY = `${MONTH}-14`;
const NOW = new Date(`${DAY}T02:45:00Z`);
const KEY_ENV = { ANTHROPIC_API_KEY: "sk-test" };
const mails: { subject: string; text: string }[] = [];

async function clean() {
  await db.delete(limitCounters).where(like(limitCounters.period, `${MONTH}%`));
  await db.delete(monitorState).where(like(monitorState.key, `limit_alert:%:${MONTH}-%`));
  await db.delete(monitorState).where(eq(monitorState.key, "ai_health_last"));
  // Only the rows this file writes: the services the check reads, not every ai_key_source row (other tests own others).
  await db.delete(monitorState).where(inArray(monitorState.key, ["web", "worker", "mcp"].map((s) => `ai_key_source:${s}`)));
}
beforeEach(async () => {
  await clean();
  mails.length = 0;
  vi.stubEnv("ALERT_EMAIL", "ops@example.test");
  setEmailSender(async (m) => void mails.push({ subject: m.subject, text: m.text }));
  configureProviderEvents(db, { now: NOW, purgeScope: "ai1~" });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  setEmailSender(null);
  setAiTestOverrides({});
});
afterAll(clean);

const month = () => readCounter(db, "platform", "ai_health_micro_usd", MONTH);

describe("runAiHealthCheck", () => {
  it("ok: calls the cheapest model with a fixed prompt and meters the cost into the platform spend", async () => {
    const calls: unknown[] = [];
    const model: AiModel = async (req) => (calls.push(req), { text: "OK", inputTokens: 20, outputTokens: 5 });
    setAiTestOverrides({ model, env: KEY_ENV });
    const before = await platformSpentMicroUsd(db as never, NOW);
    expect(await runAiHealthCheck(db, { now: NOW })).toEqual({ outcome: "ok" });
    const cheapest = (Object.keys(AI_MODELS) as (keyof typeof AI_MODELS)[]).sort(
      (a, b) => AI_MODELS[a].base.inputPerMTokMicroUsd + AI_MODELS[a].base.outputPerMTokMicroUsd - (AI_MODELS[b].base.inputPerMTokMicroUsd + AI_MODELS[b].base.outputPerMTokMicroUsd),
    )[0]!;
    expect(cheapestModel()).toBe(cheapest);
    expect(calls).toEqual([{ model: cheapest, system: expect.any(String), user: "ping", maxTokens: AI_HEALTH.maxTokens }]);
    const cost = costMicroUsd(cheapest, 20, 5);
    expect(cost).toBeGreaterThan(0);
    expect(await month()).toBe(cost);
    expect((await platformSpentMicroUsd(db as never, NOW)) - before).toBe(cost);
    expect(mails).toHaveLength(0);
  });

  it("failed, auth: counted and alerted once by the provider hook, with no second email from the check", async () => {
    setAiTestOverrides({ env: KEY_ENV });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    const r = await runAiHealthCheck(db, { now: NOW });
    await flushProviderEvents();
    expect(r).toMatchObject({ outcome: "failed", status: 401, kind: "auth" });
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toContain("anthropic");
    const rows = await db.select().from(limitCounters).where(and(eq(limitCounters.scope, "provider_failure"), eq(limitCounters.period, DAY)));
    expect(rows.map((x) => x.kind)).toEqual(["anthropic|messages|401|auth|platform"]);
    // The job wrapper rethrows, so job_runs records the failure with its CoreError text.
    await expect(runAiHealthJob(db, { now: NOW })).rejects.toMatchObject({ code: "CONFLICT", status: 401 });
  });

  it("a database error after a successful AI call is not reported as an AI failure", async () => {
    const model: AiModel = async () => ({ text: "OK", inputTokens: 20, outputTokens: 5 });
    setAiTestOverrides({ model, env: KEY_ENV });
    const bump = vi.spyOn(counters, "bumpCounter").mockRejectedValueOnce(new Error("connection terminated"));
    try {
      await expect(runAiHealthCheck(db, { now: NOW })).rejects.toThrow("connection terminated");
    } finally {
      bump.mockRestore();
    }
    await flushProviderEvents();
    expect(mails).toHaveLength(0); // no "AI health check failed" email
    expect((await db.select().from(monitorState).where(eq(monitorState.key, "ai_health_last"))).length).toBe(0); // not recorded as failed
    expect(await month()).toBe(0);
  });

  it("failed, 5xx: the check alerts itself, once a day", async () => {
    setAiTestOverrides({ env: KEY_ENV });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    expect(await runAiHealthCheck(db, { now: NOW })).toMatchObject({ outcome: "failed", status: 503, kind: "server" });
    await runAiHealthCheck(db, { now: NOW });
    await flushProviderEvents();
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toMatch(/AI health check failed/);
    expect(mails[0]!.text).toContain("HTTP 503");
  });

  it("failed, network: status 0 alerts through the check", async () => {
    setAiTestOverrides({ env: KEY_ENV });
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("down"))));
    expect(await runAiHealthCheck(db, { now: NOW })).toMatchObject({ outcome: "failed", status: 0, kind: "network" });
    await flushProviderEvents();
    expect(mails).toHaveLength(1);
  });

  it("not_configured: no model call; alerts only when a key that worked is gone", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    setAiTestOverrides({ env: {} });
    expect(await runAiHealthCheck(db, { now: NOW })).toEqual({ outcome: "not_configured" });
    expect(mails).toHaveLength(0); // a server that never had AI is never alerted
    expect(fetchSpy).not.toHaveBeenCalled();
    await db.insert(monitorState).values({ key: "ai_health_last", value: "ok", updatedAt: NOW }).onConflictDoUpdate({ target: monitorState.key, set: { value: "ok" } });
    expect(await runAiHealthCheck(db, { now: NOW })).toEqual({ outcome: "not_configured" });
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toMatch(/no longer set up/);
  });

  it("skipped_budget: a spent platform cap means no model call", async () => {
    const model = vi.fn();
    setAiTestOverrides({ model: model as never, env: { ...KEY_ENV, AI_MONTHLY_BUDGET_USD: "0" } });
    expect(await runAiHealthCheck(db, { now: NOW })).toEqual({ outcome: "skipped_budget" });
    expect(model).not.toHaveBeenCalled();
    expect(await month()).toBe(0);
  });

  it("alerts once a day when another service reports no key, and ignores a row older than 7 days", async () => {
    const model: AiModel = async () => ({ text: "OK", inputTokens: 1, outputTokens: 1 });
    setAiTestOverrides({ model, env: KEY_ENV });
    await db.insert(monitorState).values({ key: "ai_key_source:mcp", value: "missing", updatedAt: new Date(NOW.getTime() - 3_600_000) });
    await db.insert(monitorState).values({ key: "ai_key_source:web", value: "missing", updatedAt: new Date(NOW.getTime() - 8 * 86_400_000) });
    await runAiHealthCheck(db, { now: NOW });
    await runAiHealthCheck(db, { now: NOW });
    expect(mails.map((m) => m.subject)).toEqual(["[SynGMB] AI key missing on mcp"]);
  });
});
