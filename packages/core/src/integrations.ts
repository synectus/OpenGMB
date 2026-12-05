import { monitorState, type Db } from "@opengmb/db";
import { configureLimitEvents } from "./limits/alerts";
import { configureProviderEvents } from "./monitoring/provider-failures";

/** Community edition: every key comes from the environment (the .env file), nothing is stored in the app. */
export const INTEGRATION_KEYS = [
  "GOOGLE_MAPS_BROWSER_KEY",
  "RESEND_API_KEY",
  "EMAIL_FROM",
  "PUBSUB_AUDIENCE",
  "PUBSUB_SERVICE_ACCOUNT_EMAIL",
  "PUBSUB_TOPIC",
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  "VAPID_SUBJECT",
  "ANTHROPIC_API_KEY",
  "PIXABAY_API_KEY",
  "OPENAI_API_KEY",
  "DATAFORSEO_LOGIN",
  "DATAFORSEO_PASSWORD",
  "GOOGLE_PLACES_SERVER_KEY",
] as const;
export type IntegrationKey = (typeof INTEGRATION_KEYS)[number];

type Env = Record<string, string | undefined>;

export function getIntegration(key: IntegrationKey, env: Env = process.env): string | undefined {
  return env[key]?.trim() || undefined;
}

export async function getIntegrationFresh(key: IntegrationKey, env: Env = process.env): Promise<string | undefined> {
  return getIntegration(key, env);
}

export const getIntegrationReloaded = getIntegrationFresh;

export const integrationEnv = (env: Env = process.env): Env => ({ ...env });

/** Community edition: the AI key comes from the environment only, so its source is "env" or "missing". */
export function effectiveIntegrationsLine(service: string, env: Env = process.env): string {
  const on = getIntegration("ANTHROPIC_API_KEY", env) ? "on" : "off";
  return `[startup] ${service}: effective (env) ai=${on} ai_key_source=${on === "on" ? "env" : "missing"}`;
}

/** Re-record the key source at least this often, so a stable service stays fresh for the AI health check's 7-day rule (same as the full edition). */
const AI_KEY_SOURCE_REFRESH_MS = 24 * 60 * 60 * 1000;
const lastKeySource = new Map<string, { source: string; at: number }>();
let timer = false;

/**
 * Records the AI key source per service in monitor_state (the daily AI health check reads it): at boot, when the source changes,
 * and at least once every 24 hours (startIntegrations re-checks every minute). Never throws.
 */
export async function recordAiKeySource(db: Db, service: string, now: Date = new Date(), env: Env = process.env): Promise<void> {
  try {
    const source = getIntegration("ANTHROPIC_API_KEY", env) ? "env" : "missing";
    const last = lastKeySource.get(service);
    if (last && last.source === source && now.getTime() - last.at < AI_KEY_SOURCE_REFRESH_MS) return;
    await db
      .insert(monitorState)
      .values({ key: `ai_key_source:${service}`, value: source, updatedAt: now })
      .onConflictDoUpdate({ target: monitorState.key, set: { value: source, updatedAt: now } });
    lastKeySource.set(service, { source, at: now.getTime() });
  } catch (e) {
    console.error("[integrations] could not record the AI key source", e); // the error itself: the db client's inspect hook hides bound values (this stand-in file takes no imports of its own)
  }
}

export async function startIntegrations(service: string, db: Db): Promise<void> {
  configureLimitEvents(db);
  configureProviderEvents(db);
  console.log(`[startup] ${service}: integration keys are read from the environment`);
  console.log(effectiveIntegrationsLine(service));
  await recordAiKeySource(db, service);
  if (timer) return;
  timer = true;
  setInterval(() => void recordAiKeySource(db, service), 60_000).unref();
}
