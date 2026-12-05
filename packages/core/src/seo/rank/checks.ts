import { and, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { gridConfigs, gridRuns, gridTasks, siteRankChecks, type Db, type Tx } from "@opengmb/db";
import { orgIsActive } from "../../account-state";
import { SEO_RANK } from "../../config/seo";
import { notifyBudgetExceeded } from "../../geogrid/budget-alert";
import { isDue } from "../../geogrid/schedule";
import { workerAudit } from "../../reviews/reply-state";
import { settleSiteRankCheck } from "./settle";
import { CoreError } from "../../errors";
import { hasByoKey } from "../../geogrid/byo";
import { BudgetExceededError, getGridBilling, PlatformCapExceededError } from "../../geogrid/cost";
import { failRun, finalizeRunIfSettled, GRID_COLLECT_QUEUE, requestGridRuns } from "../../geogrid/run";
import { enqueueJobOnce } from "../../jobs";
import { GEOGRID_DEFAULTS } from "../../config/geogrid";
import type { DriverRegistry } from "../../geogrid/drivers";
import { CreditExhaustedError } from "../../billing";
import type { ActionAuditEntry } from "../../registry";
import { rankPrice } from "./price";
import { volumeSnapshot } from "./volumes";

type CheckRow = typeof siteRankChecks.$inferSelect;
export type SkipReason = "budget_exceeded" | "credit_exhausted" | "platform_cap_exceeded";

export const skipReasonOf = (e: unknown): SkipReason | null =>
  e instanceof CreditExhaustedError
    ? "credit_exhausted"
    : e instanceof PlatformCapExceededError
      ? "platform_cap_exceeded"
      : e instanceof BudgetExceededError
        ? "budget_exceeded"
        : null;

/**
 * Start one check of a site tracker inside the caller's transaction: lock the config, reuse the check that is still
 * running if there is one, else snapshot the stored volumes, write the check row and request one run per keyword on the
 * K4 path (budget, platform cap and credit are checked for the whole check before a run is written). A gate refusal marks
 * THIS check `skipped` with the reason and rethrows: the action's transaction rolls it back, the scheduler keeps it.
 */
export async function requestSiteRankCheck(
  tx: Tx,
  p: { configId: string; requestedBy: string | null; audit: (e: ActionAuditEntry) => Promise<void>; drivers: DriverRegistry; now?: Date },
): Promise<{ check: CheckRow; reused: boolean }> {
  const [config] = await tx.select().from(gridConfigs).where(and(eq(gridConfigs.id, p.configId), eq(gridConfigs.kind, "site_rank"))).for("update");
  if (!config) throw new CoreError("NOT_FOUND", "Rank tracker not found");
  const [running] = await tx
    .select()
    .from(siteRankChecks)
    .where(and(eq(siteRankChecks.configId, config.id), eq(siteRankChecks.status, "running")))
    .limit(1);
  if (running) return { check: running, reused: true };
  // Re-checked under the lock: a pause or removal that won the race stops the charge.
  if (!config.active || !config.siteId) throw new CoreError("INVALID_INPUT", "Resume the tracker first");
  if (config.keywords.length === 0) throw new CoreError("INVALID_INPUT", "Add keywords to the tracker first");

  const byo = await hasByoKey(tx, config.orgId);
  const dataSource = p.drivers.dataSource(config.driverId, { byo });
  const billing = await getGridBilling(tx, config.orgId);
  const price = rankPrice({ keywords: config.keywords.length, schedule: config.rankSchedule ?? "daily", markupPercent: billing.markupPercent, byo });
  const volumes = await volumeSnapshot(tx, {
    orgId: config.orgId,
    workspaceId: config.workspaceId,
    countryIso: config.countryIso ?? "",
    cityName: config.searchLocationName,
    keywords: config.keywords,
  });
  const [check] = await tx
    .insert(siteRankChecks)
    .values({
      orgId: config.orgId,
      workspaceId: config.workspaceId,
      configId: config.id,
      siteId: config.siteId,
      status: "running",
      keywordCount: config.keywords.length,
      keywords: volumes,
      dataSource,
      byo,
      chargeEstimateUsd: (dataSource === "live" && !byo ? price.perCheckUsd : 0).toFixed(4),
      requestedBy: p.requestedBy,
    })
    .returning();
  try {
    await requestGridRuns(tx, { config, requestedBy: p.requestedBy, audit: p.audit, drivers: p.drivers, now: p.now, checkId: check!.id });
  } catch (e) {
    const reason = skipReasonOf(e);
    if (reason) await tx.update(siteRankChecks).set({ status: "skipped", skipReason: reason, settledAt: new Date() }).where(eq(siteRankChecks.id, check!.id));
    throw e;
  }
  return { check: check!, reused: false };
}

/**
 * Daily schedule for site trackers, run next to enqueueDueGridRuns by the same cron. Mirrors it: a due tracker's
 * schedule mark is set first, so one that cannot be afforded is skipped whole (one `skipped` check row, the audit
 * `geogrid.schedule_skipped`, an owner notice for budget and cap) and waits for its next period. A period in which the
 * previous check is still running is also recorded as one `skipped` row. `orgIds` is for tests.
 */
export async function enqueueDueSiteRankChecks(
  db: Db,
  deps: { drivers: DriverRegistry; now?: Date; orgIds?: string[]; alert?: (subject: string, text: string) => Promise<unknown> },
): Promise<{ checked: number; enqueued: number; skipped: number }> {
  const now = deps.now ?? new Date();
  const candidates = await db
    .select({ id: gridConfigs.id })
    .from(gridConfigs)
    .where(
      and(
        eq(gridConfigs.kind, "site_rank"),
        eq(gridConfigs.active, true),
        isNotNull(gridConfigs.siteId),
        deps.orgIds ? inArray(gridConfigs.orgId, deps.orgIds) : undefined,
        orgIsActive(gridConfigs.orgId),
      ),
    );
  let enqueued = 0;
  let skipped = 0;
  for (const { id } of candidates) {
    await db.transaction(async (tx) => {
      const [config] = await tx.select().from(gridConfigs).where(eq(gridConfigs.id, id)).for("update");
      if (!config || !config.active || !config.siteId || !config.rankSchedule || !isDue(config.rankSchedule, config.lastScheduledAt, now)) return;
      await tx.update(gridConfigs).set({ lastScheduledAt: now }).where(eq(gridConfigs.id, id));
      const audit = workerAudit(tx, config.orgId);
      try {
        const r = await requestSiteRankCheck(tx, { configId: id, requestedBy: null, audit, drivers: deps.drivers, now });
        if (!r.reused) {
          enqueued++;
          return;
        }
        // The previous check is still working: this period is not silently lost, it is recorded.
        skipped++;
        await tx.insert(siteRankChecks).values({
          orgId: config.orgId,
          workspaceId: config.workspaceId,
          configId: config.id,
          siteId: config.siteId,
          status: "skipped",
          skipReason: "previous_running",
          keywordCount: config.keywords.length,
          dataSource: r.check.dataSource,
          byo: r.check.byo,
          chargeEstimateUsd: "0",
          settledAt: now,
        });
      } catch (e) {
        const reason = skipReasonOf(e);
        if (!reason) throw e;
        skipped++;
        await audit({
          action: "geogrid.schedule_skipped",
          entityType: "site",
          entityId: config.siteId,
          before: null,
          after: { reason, message: (e as Error).message },
        });
        if (reason !== "credit_exhausted") {
          await notifyBudgetExceeded(tx, { orgId: config.orgId, scope: reason === "platform_cap_exceeded" ? "platform" : "org", now, alert: deps.alert });
        }
      }
    });
  }
  return { checked: candidates.length, enqueued, skipped };
}

/**
 * Cancel a tracker's queued runs at $0, set-based: one UPDATE ... RETURNING (a worker that already took a run holds its row
 * lock, so that run is no longer `queued` when the update re-reads it and is left to settle and be charged), one audit row and
 * one settle per affected check. Used by removal and by pause. A queued run has no tasks and nothing was bought for it.
 */
export async function cancelQueuedSiteRuns(tx: Tx, p: { configId: string; orgId: string; reason: string }): Promise<number> {
  const cancelled = await tx
    .update(gridRuns)
    // providerCostUsd as failRun sets it: a cancelled run bought nothing and must stop counting its estimate toward the shared daily cap.
    .set({ status: "failed", error: p.reason, costChargedUsd: "0.0000", providerCostUsd: sql`coalesce(${gridRuns.providerCostUsd}, 0)`, finishedAt: new Date() })
    .where(and(eq(gridRuns.configId, p.configId), eq(gridRuns.status, "queued")))
    .returning({ id: gridRuns.id, checkId: gridRuns.checkId });
  if (cancelled.length === 0) return 0;
  await workerAudit(tx, p.orgId)({
    action: "geogrid.runs_cancelled",
    entityType: "site_rank_check",
    entityId: cancelled[0]!.checkId ?? p.configId,
    before: null,
    // Counts and the check ids; never run ids or the config id.
    after: { reason: p.reason, cancelled: cancelled.length, checkIds: [...new Set(cancelled.map((r) => r.checkId))], costChargedUsd: 0 },
  });
  for (const checkId of new Set(cancelled.map((r) => r.checkId).filter((c): c is string => !!c))) await settleSiteRankCheck(tx, checkId);
  return cancelled.length;
}

/**
 * Remove a site tracker from its site without losing money or history. Queued runs are cancelled at $0 ("cancelled: tracker
 * removed"); a run already running is left to settle and be charged (it was bought). The tracker is switched off and detached
 * (site_id null), never deleted, so no run row vanishes undebited. Used by `seo.rank.save { removeTracker }` and `seo.sites.remove`.
 */
export async function detachSiteRankTracker(tx: Tx, p: { configId: string }): Promise<{ cancelled: number }> {
  const [config] = await tx.select().from(gridConfigs).where(and(eq(gridConfigs.id, p.configId), eq(gridConfigs.kind, "site_rank"))).for("update");
  if (!config) return { cancelled: 0 };
  const cancelled = await cancelQueuedSiteRuns(tx, { configId: config.id, orgId: config.orgId, reason: "cancelled: tracker removed" });
  await tx.update(gridConfigs).set({ active: false, siteId: null, updatedAt: new Date() }).where(eq(gridConfigs.id, config.id));
  return { cancelled };
}

/**
 * Sweep repair for site checks (called by the geogrid sweep), modelled on what the K4 task sweep does and never harsher:
 *  - active organizations only (a suspended organization's collects are deferred and stay `received`; they resume on unsuspend);
 *  - a check whose runs have all settled but that was left running is settled (an old-worker collect knew nothing of the check);
 *  - a `received` task is never failed: if its collect has not finished for the stale age its collect job is queued again;
 *  - a `submitted` task is left to the task sweep, which gives up on the same terms as for K4 (measured from the task);
 *  - a run still `queued` (pg-boss gave up) with no task, or `running` with only `pending` tasks (the worker died while submitting),
 *    is cancelled at $0 once the RUN is older than SEO_RANK.stuckCheckAfterMs, so one stuck run cannot block every later check.
 * Locks are taken task first, then run, as processGridCollect does.
 */
export async function repairSiteRankChecks(db: Db, opts: { now?: Date; orgIds?: string[] } = {}): Promise<{ checked: number; settled: number; failedRuns: number; requeued: number }> {
  const now = opts.now ?? new Date();
  const stuckBefore = new Date(now.getTime() - SEO_RANK.stuckCheckAfterMs);
  const staleBefore = new Date(now.getTime() - GEOGRID_DEFAULTS.staleTaskAfterMs);
  const open = await db
    .select({ id: siteRankChecks.id })
    .from(siteRankChecks)
    .where(and(eq(siteRankChecks.status, "running"), opts.orgIds ? inArray(siteRankChecks.orgId, opts.orgIds) : undefined, orgIsActive(siteRankChecks.orgId)));
  let settled = 0;
  let failedRuns = 0;
  let requeued = 0;
  for (const c of open) {
    await db.transaction(async (tx) => {
      // received tasks whose collect has not finished: queue the collect again (a duplicate collect finds the task done and does nothing).
      const received = await tx
        .select({ id: gridTasks.id, receivedAt: gridTasks.receivedAt, createdAt: gridTasks.createdAt, runId: gridTasks.runId })
        .from(gridTasks)
        .innerJoin(gridRuns, eq(gridRuns.id, gridTasks.runId))
        .where(and(eq(gridRuns.checkId, c.id), eq(gridTasks.status, "received"), lt(sql`coalesce(${gridTasks.receivedAt}, ${gridTasks.createdAt})`, sql`${staleBefore.toISOString()}::timestamptz`)));
      for (const r of received) {
        const [task] = await tx.select().from(gridTasks).where(eq(gridTasks.id, r.id)).for("update");
        if (task?.status !== "received") continue;
        const since = (r.receivedAt ?? r.createdAt).getTime();
        if (now.getTime() - since >= SEO_RANK.receivedGiveUpAfterMs) {
          // Gave up: the same path as a collect that fails on its final attempt (processGridCollect): the task fails, the run settles.
          await tx.update(gridTasks).set({ status: "failed", error: "collect_failed: the result was never collected within 24h" }).where(eq(gridTasks.id, task.id));
          await finalizeRunIfSettled(tx, task.runId);
          failedRuns++;
          continue;
        }
        // Queue the collect again WITHOUT touching receivedAt, so the age keeps counting toward the limit above.
        // K4 never repeats this (its sweep moves a submitted task to received once). Here the repair runs every sweep, so the job is
        // throttled to one per task per hour (fixed window) instead of one per sweep.
        if (await enqueueJobOnce(tx, GRID_COLLECT_QUEUE, { taskId: task.id }, { key: `repair:${task.id}`, seconds: 3600 })) requeued++;
      }
      // Runs with nothing handed to the provider: tasks locked first, then the run.
      const candidates = await tx
        .select({ id: gridRuns.id, orgId: gridRuns.orgId })
        .from(gridRuns)
        .where(and(eq(gridRuns.checkId, c.id), inArray(gridRuns.status, ["queued", "running"]), lt(sql`coalesce(${gridRuns.startedAt}, ${gridRuns.createdAt})`, sql`${stuckBefore.toISOString()}::timestamptz`)));
      for (const r of candidates) {
        const tasks = await tx.select({ status: gridTasks.status }).from(gridTasks).where(eq(gridTasks.runId, r.id)).for("update");
        if (tasks.some((x) => x.status !== "pending")) continue;
        const [run] = await tx.select({ status: gridRuns.status }).from(gridRuns).where(eq(gridRuns.id, r.id)).for("update");
        if (!run || (run.status !== "queued" && run.status !== "running")) continue;
        await failRun(tx, r.orgId, r.id, "stuck: no result");
        failedRuns++;
      }
      if (await settleSiteRankCheck(tx, c.id)) settled++;
    });
  }
  return { checked: open.length, settled, failedRuns, requeued };
}
