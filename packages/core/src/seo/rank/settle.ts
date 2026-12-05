import { and, eq, inArray } from "drizzle-orm";
import { gridPoints, gridRuns, siteRankChecks, type Tx } from "@opengmb/db";
import { SEO_RANK } from "../../config/seo";
import { workerAudit } from "../../reviews/reply-state";
import { normalizeSeed } from "../keywords/estimate";
import { shareOfVoice } from "./sov";

/**
 * Close a check once every one of its runs has settled: write the share of voice (once, never recomputed) and the
 * status. Safe to call from any run's settle, from the sweep, and twice: the check row is locked and only a `running`
 * check is touched. Returns whether this call settled it.
 */
export async function settleSiteRankCheck(tx: Tx, checkId: string): Promise<boolean> {
  const [check] = await tx.select().from(siteRankChecks).where(eq(siteRankChecks.id, checkId)).for("update");
  if (!check || check.status !== "running") return false;
  // Cheap first: while any run is still working (all but the last settle of a check) one row answers, not the whole check.
  const [working] = await tx.select({ id: gridRuns.id }).from(gridRuns).where(and(eq(gridRuns.checkId, checkId), inArray(gridRuns.status, ["queued", "running"]))).limit(1);
  if (working) return false;
  // One query for every run of the check with its single point.
  const runs = await tx
    .select({ status: gridRuns.status, error: gridRuns.error, charged: gridRuns.costChargedUsd, keyword: gridRuns.keyword, organicRank: gridPoints.organicRank })
    .from(gridRuns)
    .leftJoin(gridPoints, eq(gridPoints.runId, gridRuns.id))
    .where(eq(gridRuns.checkId, checkId));
  if (runs.length === 0 || runs.some((r) => r.status === "queued" || r.status === "running")) return false;
  const volumes = new Map<string, number | null>();
  for (const k of (check.keywords ?? []) as { keyword: string; volume: number | null }[]) volumes.set(normalizeSeed(k.keyword), k.volume ?? null);
  const sov = shareOfVoice(
    runs.map((r) => ({ v: volumes.get(normalizeSeed(r.keyword)) ?? null, p: r.organicRank, collected: r.status === "done" })),
    SEO_RANK.sov.model,
  );
  await tx
    .update(siteRankChecks)
    .set({
      status: sov ? "done" : "failed",
      sovModel: sov ? SEO_RANK.sov.model : null,
      sovBasis: sov?.basis ?? null,
      sovPercent: sov ? sov.percent.toFixed(2) : null,
      sovCounted: sov?.counted ?? null,
      resultsMissing: runs.filter((r) => r.status !== "done").length,
      settledAt: new Date(),
    })
    .where(eq(siteRankChecks.id, checkId));
  // The ONE audit row of the check (its runs write none): the site, the check id and numbers; no run ids, no config id, no keyword text.
  // Money is recorded the way K4's run_finished records it: the charged total.
  const cancelled = runs.filter((r) => r.status === "failed" && (r.error ?? "").startsWith("cancelled")).length;
  const done = runs.filter((r) => r.status === "done").length;
  await workerAudit(tx, check.orgId)({
    action: "seo.rank.check_settled",
    entityType: "site",
    entityId: check.siteId ?? checkId,
    before: null,
    after: {
      checkId,
      status: sov ? "done" : "failed",
      keywords: runs.length,
      done,
      failed: runs.length - done - cancelled,
      cancelled,
      costChargedUsd: runs.reduce((s, r) => s + Number(r.charged ?? 0), 0),
      sovPercent: sov?.percent ?? null,
      sovBasis: sov?.basis ?? null,
      counted: sov?.counted ?? 0,
    },
  });
  return true;
}
