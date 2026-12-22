import { and, eq } from "drizzle-orm";
import { platformDfsSpend, workspaces, type Db, type Tx } from "@opengmb/db";
import { z } from "zod";
import { AccessError, authorize, type Actor } from "../../actor";
import { usdToMicro } from "../../ai/money";
import { assertCredit, availableCreditUsd } from "../../billing";
import { notifyBudgetExceeded } from "../../geogrid/budget-alert";
import { BudgetExceededError, PlatformCapExceededError, assertWithinBudget, assertWithinPlatformCap, getGridBilling, monthToDateUsd } from "../../geogrid/cost";
import type { RankSource } from "../../geogrid/drivers/source";
import { chargeShownUsd } from "../money";

export async function loadWorkspace(tx: Tx | Db, actor: Actor, workspaceId: string, permission: "geogrid:read" | "geogrid:manage" | "geogrid:cost") {
  const [ws] = await tx.select({ id: workspaces.id }).from(workspaces).where(and(eq(workspaces.id, workspaceId), eq(workspaces.orgId, actor.orgId)));
  if (!ws) throw new AccessError("NOT_FOUND", "Workspace not found", { reason: "not_found_in_workspace", resource: "workspace" });
  authorize(actor, permission, { workspaceId });
}

/** The price shown, reserved and capped. An own-key (byo) run is billed by DataForSEO to the customer: nothing is charged here. */
export async function priceOf(tx: Tx | Db, orgId: string, providerUsd: number, byo: boolean) {
  if (byo) return { providerUsd, chargedUsd: 0 };
  const markup = (await getGridBilling(tx, orgId)).markupPercent;
  return { providerUsd, chargedUsd: chargeShownUsd(providerUsd, markup) };
}

export const priceOut = z.object({
  providerUsd: z.number(),
  chargedUsd: z.number(),
  cached: z.boolean(),
  cachedRunId: z.string().nullable(),
  cachedAt: z.string().nullable(),
  /** True when the reused run is still queued or running (nothing more to pay), false for a stored result. */
  inFlight: z.boolean(),
  /** Data source right now: fixture and sandbox are never charged. */
  source: z.enum(["fixture", "sandbox", "live"]),
  /** True when the organization's own DataForSEO key pays: chargedUsd is 0. */
  byo: z.boolean(),
  /** Credit left after queued runs; null when billing is off. */
  balanceUsd: z.number().nullable(),
  monthToDateUsd: z.number(),
  monthlyBudgetUsd: z.number(),
  remainingBudgetUsd: z.number(),
  wouldExceed: z.boolean(),
  priceSourceUrls: z.array(z.string()),
  priceVerifiedOn: z.string(),
});
export type PriceInfo = z.output<typeof priceOut>;

export async function priceInfo(
  tx: Tx,
  actor: Actor,
  p: { providerUsd: number; chargedUsd: number; cached: { id: string; status: string; createdAt: Date } | null; source: RankSource; byo: boolean; sourceUrls: string[]; verifiedOn: string; now: Date },
): Promise<PriceInfo> {
  const billing = await getGridBilling(tx, actor.orgId);
  const spent = await monthToDateUsd(tx, actor.orgId, p.now);
  const charged = p.cached ? 0 : p.chargedUsd;
  const remaining = billing.monthlyBudgetUsd - spent;
  return {
    providerUsd: p.cached ? 0 : p.providerUsd,
    chargedUsd: charged,
    cached: !!p.cached,
    cachedRunId: p.cached?.id ?? null,
    cachedAt: p.cached ? p.cached.createdAt.toISOString() : null,
    inFlight: !!p.cached && p.cached.status !== "done",
    source: p.source,
    byo: p.byo,
    balanceUsd: await availableCreditUsd(tx, actor.orgId, p.now),
    monthToDateUsd: spent,
    monthlyBudgetUsd: billing.monthlyBudgetUsd,
    remainingBudgetUsd: remaining,
    wouldExceed: !p.byo && p.source === "live" && charged > remaining + 1e-9,
    priceSourceUrls: p.sourceUrls,
    priceVerifiedOn: p.verifiedOn,
  };
}

/** The price line of a paid write's MCP preview: live, own key, fixture and cached (the same wording as keyword research). */
export function priceLine(e: PriceInfo, maxChargeUsd: number): string {
  const max = `$${maxChargeUsd.toFixed(2)}`;
  const live = e.source === "live";
  const from = e.balanceUsd === null ? "" : " from your credit";
  if (e.byo) {
    return e.cached
      ? `free now (stored result from ${e.cachedAt?.slice(0, 10)})`
      : `billed by DataForSEO to your own account (up to $${(Math.ceil(Math.round(e.providerUsd * 1e4) / 100) / 100).toFixed(2)} at their price); OpenGMB charges nothing`;
  }
  if (e.cached) {
    return live
      ? `free now (stored result from ${e.cachedAt?.slice(0, 10)}); at most ${max}${from} if the stored result has expired when this is applied`
      : `free now (stored result from ${e.cachedAt?.slice(0, 10)})`;
  }
  return live ? `$${e.chargedUsd.toFixed(2)}${from}` : `free in ${e.source} mode (the live price would be $${e.chargedUsd.toFixed(2)})`;
}

/**
 * The gate chain, in the order of rank scans and keyword research: monthly budget, wallet credit, platform daily cap, then the
 * platform spend row that the job settles. Returns the spend row id. An own-key run and a fixture or sandbox run take none.
 */
export async function reserveSpend(
  tx: Tx,
  db: Db,
  actor: Actor,
  p: { source: RankSource; byo: boolean; chargedUsd: number; providerUsd: number; kind: "seo_serp" | "seo_list_metrics" | "seo_domain" | "seo_competitors" | "seo_gap" | "seo_planner" | "seo_businesses"; now: Date },
): Promise<string | null> {
  if (p.source !== "live" || p.byo) return null;
  try {
    await assertWithinBudget(tx, actor.orgId, p.chargedUsd, p.now);
    await assertCredit(tx, actor.orgId, usdToMicro(p.chargedUsd), p.now);
    await assertWithinPlatformCap(tx, p.providerUsd, p.now);
  } catch (e) {
    // The action's transaction rolls back on the throw, so the owner alert goes in its own transaction first.
    if (e instanceof BudgetExceededError || e instanceof PlatformCapExceededError) {
      const scope = e instanceof PlatformCapExceededError ? "platform" : "org";
      await db.transaction((t) => notifyBudgetExceeded(t, { orgId: actor.orgId, scope, audit: false }));
    }
    throw e;
  }
  const [s] = await tx.insert(platformDfsSpend).values({ kind: p.kind, costUsd: p.providerUsd.toFixed(4) }).returning({ id: platformDfsSpend.id });
  return s!.id;
}
