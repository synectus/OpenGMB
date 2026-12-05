import { eq, like } from "drizzle-orm";
import { monitorState, type Db } from "@opengmb/db";
import { AI_MODELS, type AiModelId } from "../config/ai-models";
import { AI_HEALTH } from "../config/monitoring";
import { AiProviderError, aiEnv, getAiModel } from "../ai/model";
import { costMicroUsd, estimateMaxCostMicroUsd } from "../ai/money";
import { AI_HEALTH_COUNTER, lockAiBudget, platformSpentMicroUsd } from "../ai/usage";
import { effectiveCapMicroUsd } from "../limits/ai-cap";
import { claimLimitAlert } from "../limits/alerts";
import { bumpCounter, utcDayKey } from "../limits/counters";
import { sendAlert } from "./alert";
import type { FailureKind } from "./provider-failures";

export type AiHealthResult =
  | { outcome: "ok" }
  | { outcome: "skipped_budget" }
  | { outcome: "not_configured" }
  | { outcome: "failed"; status: number | null; kind: FailureKind; error: unknown };

type Alert = (subject: string, text: string) => Promise<unknown>;
type Deps = { now?: Date; alert?: Alert };

const LAST_KEY = "ai_health_last";
const SYSTEM = "Reply with the single word OK.";
const USER = "ping"; // fixed text: no customer data ever goes into this call
/** A service's key-source row older than this is ignored (the service may be gone). */
const SOURCE_FRESH_MS = 7 * 24 * 3_600_000;
const SERVICES = ["web", "worker", "mcp"] as const;

/** The cheapest model by its normal (base) price, so the check costs as little as possible. */
export function cheapestModel(): AiModelId {
  const price = (id: AiModelId) => AI_MODELS[id].base.inputPerMTokMicroUsd + AI_MODELS[id].base.outputPerMTokMicroUsd;
  return (Object.keys(AI_MODELS) as AiModelId[]).reduce((a, b) => (price(b) < price(a) ? b : a));
}

async function setLast(db: Db, value: string, now: Date) {
  await db
    .insert(monitorState)
    .values({ key: LAST_KEY, value, updatedAt: now })
    .onConflictDoUpdate({ target: monitorState.key, set: { value, updatedAt: now } });
}

/**
 * One tiny metered call through getAiModel(), under the platform budget lock. A 401/402/403 is already counted and alerted by
 * the provider hook (provider-failures.ts), so only other failures alert here (once a UTC day). Returns the outcome; a
 * failure carries the error so the job wrapper can rethrow it for job_runs.
 */
export async function runAiHealthCheck(db: Db, deps: Deps = {}): Promise<AiHealthResult> {
  const now = deps.now ?? new Date();
  const alert = deps.alert ?? sendAlert;
  const day = utcDayKey(now);
  const month = now.toISOString().slice(0, 7);
  const env = aiEnv();
  const model = getAiModel(env);
  const send = async (name: string, period: string, subject: string, text: string) => {
    if (await claimLimitAlert(db, name, period, now)) await alert(subject, text).catch((e: unknown) => console.error("[ai-health] alert failed", e));
  };
  const [last] = await db.select().from(monitorState).where(eq(monitorState.key, LAST_KEY));

  if (!model) {
    // Alert only when a key that used to work is gone; a server that never had AI is never alerted.
    if (last && (last.value === "ok" || last.value === "failed")) {
      await send("ai_health_notconfigured", day, "AI is no longer set up", "The daily AI health check found no AI key on the worker, but it had one before. Drafts and replies are failing: Settings > Integrations.");
    }
    await setLast(db, "not_configured", now);
    return { outcome: "not_configured" };
  }

  const id = cheapestModel();
  const result = await db.transaction(async (tx): Promise<AiHealthResult> => {
    await lockAiBudget(tx);
    const worst = estimateMaxCostMicroUsd(id, SYSTEM.length + USER.length, AI_HEALTH.maxTokens);
    if ((await platformSpentMicroUsd(tx, now)) + worst > (await effectiveCapMicroUsd(tx, env))) return { outcome: "skipped_budget" };
    let res: Awaited<ReturnType<typeof model>>;
    try {
      res = await model({ model: id, system: SYSTEM, user: USER, maxTokens: AI_HEALTH.maxTokens });
    } catch (error) {
      const status = error instanceof AiProviderError ? error.status : null;
      return { outcome: "failed", status, kind: error instanceof AiProviderError ? error.kind : "other", error };
    }
    // Outside the try: a database error here is not an AI failure and must not be reported as one (it propagates and rolls the check back).
    // No organization to put in ai_usage, so the cost goes in a platform counter that platformSpentMicroUsd adds.
    await bumpCounter(tx, "platform", AI_HEALTH_COUNTER, month, costMicroUsd(id, res.inputTokens, res.outputTokens));
    return { outcome: "ok" };
  });

  if (result.outcome === "failed") {
    // auth and billing were already alerted (once an hour) by the provider hook.
    if (result.kind !== "auth" && result.kind !== "billing") {
      const what = result.status === null ? "an unexpected error" : result.status === 0 ? "no answer" : `HTTP ${result.status}`;
      await send("ai_health_failed", day, "The daily AI health check failed", `The AI service gave ${what} (${result.kind}) on the daily health check.`);
    }
  }
  if (result.outcome !== "skipped_budget") await setLast(db, result.outcome, now);
  await checkOtherServices(db, now, send, day);
  return result;
}

/** The worker has a key but another service reports none (the 2026-11-23 incident: mcp had no key). Once a day per service. */
async function checkOtherServices(db: Db, now: Date, send: (name: string, period: string, subject: string, text: string) => Promise<void>, day: string) {
  const rows = await db.select().from(monitorState).where(like(monitorState.key, "ai_key_source:%"));
  for (const r of rows) {
    const service = r.key.slice("ai_key_source:".length);
    if (!(SERVICES as readonly string[]).includes(service)) continue;
    if (r.value !== "missing" && r.value !== "unreadable") continue;
    if (now.getTime() - r.updatedAt.getTime() > SOURCE_FRESH_MS) continue;
    await send(
      `ai_key_service:${service}`,
      day,
      `AI key ${r.value} on ${service}`,
      `The ${service} service reports no usable AI key (${r.value}) while the worker has one. AI drafts started from ${service} fail until the key is set there or in-app: Settings > Integrations.`,
    );
  }
}

/** The scheduled job: a failed check throws, so job_runs records it as failed with its CoreError text. */
export async function runAiHealthJob(db: Db, deps: Deps = {}): Promise<AiHealthResult> {
  const r = await runAiHealthCheck(db, deps);
  if (r.outcome === "failed") throw r.error;
  return r;
}
