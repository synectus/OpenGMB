import { z } from "zod";
import type { Db, Tx } from "@opengmb/db";
import { AccessError } from "../actor";
import { isPlatformAdmin } from "../config/platform-admin";
import { MONITORING } from "../config/monitoring";
import { defineAction } from "../registry";
import { alertDelivery } from "../monitoring/alert";
import { latestAiHealthRun, AI_HEALTH_STALE_MS } from "../monitoring/ai-health-latest";
import { recentErrors } from "../monitoring/errors";
import { lastProviderAlerts, providerFailuresOn } from "../monitoring/provider-failures";
import { googleUsage } from "../monitoring/google-usage";
import { lastHeartbeat } from "../monitoring/worker";

// System health (H2). The error list, worker heartbeat and Google call counts belong to the whole
// platform, not to one organization, so like organization invites only platform administrators
// (PLATFORM_ADMIN_EMAILS) may read them, and the owner/admin permission gate runs first.
export const monitoringOverview = defineAction({
  name: "monitoring.overview",
  description:
    "System health for the whole server (platform administrators only; everyone else gets FORBIDDEN): the worker's last heartbeat and whether it is stale, how alerts are delivered (email to ALERT_EMAIL, or only written to the log), the most recent distinct server errors with how often each was seen (the full message and where it happened; only credentials are removed), and Google Business API calls per day and method against the 300 requests per minute limit. Read-only, never calls Google.",
  input: z.object({}),
  output: z.object({
    worker: z.object({
      lastHeartbeatAt: z.string().nullable(),
      state: z.enum(["unknown", "ok", "down"]),
      staleAfterMinutes: z.number(),
    }),
    alertDelivery: z.enum(["email", "log"]),
    errors: z.array(
      z.object({
        fingerprint: z.string(),
        source: z.enum(["web", "worker", "mcp"]),
        message: z.string(),
        count: z.number(),
        firstSeenAt: z.string(),
        lastSeenAt: z.string(),
        lastAlertedAt: z.string().nullable(),
        /** OPS3 + FX12: ids of the records the newest failed job was about (`locationId=<uuid>`), then a line saying where the newest occurrence happened (route, action, job, org, user). Platform administrators only, like the whole list. */
        context: z.string().nullable(),
      }),
    ),
    /** OBS1 counters: calls to our providers that failed, yesterday and today (UTC), by provider and whose key it was. Platform administrators only, like the whole result. */
    providerFailures: z.object({
      days: z.array(
        z.object({
          day: z.string(),
          rows: z.array(z.object({ provider: z.string(), operation: z.string(), status: z.number(), kind: z.string(), payer: z.enum(["platform", "customer"]), count: z.number() })),
        }),
      ),
      /** The newest alert email sent for each provider and kind, in the last 2 days. */
      lastAlerts: z.array(z.object({ provider: z.string(), kind: z.string(), at: z.string() })),
    }),
    /** The daily AI health check (worker, 02:45 UTC): its latest run, or null when none was recorded. */
    aiHealth: z
      .object({ status: z.enum(["running", "ok", "failed"]), note: z.string().nullable(), error: z.string().nullable(), startedAt: z.string(), stale: z.boolean() })
      .nullable(),
    google: z.object({
      limitPerMinute: z.number(),
      busiestMinuteLastHour: z.number(),
      days: z.array(
        z.object({
          day: z.string(),
          total: z.number(),
          methods: z.array(z.object({ method: z.string(), calls: z.number() })),
        }),
      ),
    }),
  }),
  permission: "member:invite",
  kind: "read",
  async handler({ tx, actor }) {
    if (!(await isPlatformAdmin(tx, actor.userId))) {
      throw new AccessError("FORBIDDEN", "Only platform administrators can see system health", { reason: "platform_admin_only" });
    }
    const now = new Date();
    const beat = await lastHeartbeat(tx);
    const stale = beat ? now.getTime() - beat.getTime() > MONITORING.workerStaleMs : false;
    return {
      worker: {
        lastHeartbeatAt: beat?.toISOString() ?? null,
        state: !beat ? ("unknown" as const) : stale ? ("down" as const) : ("ok" as const),
        staleAfterMinutes: MONITORING.workerStaleMs / 60000,
      },
      alertDelivery: alertDelivery(),
      errors: (await recentErrors(tx)).map((e) => ({
        fingerprint: e.fingerprint,
        source: e.source,
        message: e.message,
        count: e.count,
        firstSeenAt: e.firstSeenAt.toISOString(),
        lastSeenAt: e.lastSeenAt.toISOString(),
        lastAlertedAt: e.lastAlertedAt?.toISOString() ?? null,
        context: e.lastContext,
      })),
      providerFailures: await providerFailures(tx, now),
      aiHealth: await aiHealth(tx, now),
      google: await googleUsage(tx, now),
    };
  },
});

const utcDay = (d: Date) => d.toISOString().slice(0, 10);

/** Yesterday and today (UTC), oldest first. providerFailuresOn throws on a malformed counter, which fails the page rather than showing a wrong zero. */
async function providerFailures(tx: Db | Tx, now: Date) {
  const days = [utcDay(new Date(now.getTime() - 86_400_000)), utcDay(now)];
  return {
    days: await Promise.all(
      days.map(async (day) => ({
        day,
        rows: (await providerFailuresOn(tx, day)).map((r) => ({ ...r, payer: r.payer === "platform" ? ("platform" as const) : ("customer" as const) })),
      })),
    ),
    lastAlerts: (await lastProviderAlerts(tx)).map((a) => ({ provider: a.provider, kind: a.kind, at: a.at.toISOString() })),
  };
}

async function aiHealth(tx: Db | Tx, now: Date) {
  const run = await latestAiHealthRun(tx);
  if (!run) return null;
  return { status: run.status, note: run.note, error: run.error, startedAt: run.startedAt.toISOString(), stale: now.getTime() - run.startedAt.getTime() > AI_HEALTH_STALE_MS };
}
