import { shownPageUrl } from "../../geogrid/drivers/google-redirect";
import { and, desc, eq, gte } from "drizzle-orm";
import { gridConfigs, gridPoints, gridRuns, siteRankChecks, type Tx } from "@opengmb/db";
import { z } from "zod";
import type { Actor } from "../../actor";
import { SEO_RANK } from "../../config/seo";
import { availableCreditUsd } from "../../billing";
import { hasByoKey } from "../../geogrid/byo";
import { getGridBilling, monthToDateUsd } from "../../geogrid/cost";
import { nextScheduledRunAt } from "../../geogrid/schedule";
import type { DriverRegistry } from "../../geogrid/drivers";
import { roleHasPermission } from "../../permissions";
import { rankPrice } from "./price";

const reading = z.object({ date: z.string(), position: z.number().nullable(), url: z.string().nullable() });
export const rankOut = z.object({
  tracker: z
    .object({
      keywords: z.array(z.string()),
      city: z.string().nullable(),
      countryIso: z.string(),
      schedule: z.enum(["daily", "weekly"]),
      active: z.boolean(),
      nextRunAt: z.string().nullable(),
    })
    .nullable(),
  /** Null without geogrid:cost. perCheckUsd and projectedMonthlyUsd are what is charged (0 for sample data and an own key); list* is the live price. */
  quote: z
    .object({
      perCheckUsd: z.number(),
      projectedMonthlyUsd: z.number(),
      listPerCheckUsd: z.number(),
      listMonthlyUsd: z.number(),
      byo: z.boolean(),
      source: z.enum(["fixture", "sandbox", "live"]),
      balanceUsd: z.number().nullable(),
      remainingBudgetUsd: z.number(),
      wouldExceed: z.boolean(),
    })
    .nullable(),
  source: z.enum(["fixture", "sandbox", "live"]),
  /** What the setup form prices with, before any tracker exists. Null without geogrid:cost. */
  pricing: z
    .object({
      /** Charged per keyword per check (0 for sample data and an own key) and the live price per keyword, in dollars. */
      perKeywordUsd: z.number(),
      listPerKeywordUsd: z.number(),
      checksPerMonth: z.object({ daily: z.number(), weekly: z.number() }),
      byo: z.boolean(),
    })
    .nullable(),
  maxKeywords: z.number(),
  checks: z.array(
    z.object({
      checkId: z.string(),
      date: z.string(),
      status: z.enum(["running", "done", "failed", "skipped"]),
      skipReason: z.string().nullable(),
      sovPercent: z.number().nullable(),
      sovBasis: z.enum(["volume", "equal"]).nullable(),
      sovCounted: z.number().nullable(),
      keywordCount: z.number(),
      resultsMissing: z.number().nullable(),
    }),
  ),
  keywords: z.array(
    z.object({
      keyword: z.string(),
      latest: reading.nullable(),
      previous: reading.nullable(),
      /** Places gained since the previous reading (positive = better); null when either reading has no position. */
      change: z.number().nullable(),
      history: z.array(z.object({ date: z.string(), position: z.number().nullable() })),
    }),
  ),
  pending: z.boolean(),
  /** The newest check of the current data source failed (else null). */
  failed: z.object({ checkId: z.string(), date: z.string() }).nullable(),
});
export type RankView = z.output<typeof rankOut>;

const finite = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};
const day = (d: Date) => d.toISOString().slice(0, 10);

/** What the Rankings tab shows. A fixed number of queries however many keywords the tracker has. */
export async function loadRankView(
  tx: Tx,
  actor: Actor,
  p: { site: { id: string }; drivers: DriverRegistry; days?: number; now?: Date },
): Promise<RankView> {
  const now = p.now ?? new Date();
  const days = Math.min(Math.max(p.days ?? SEO_RANK.historyDaysDefault, 1), SEO_RANK.historyDaysMax);
  const byo = await hasByoKey(tx, actor.orgId);
  const source = p.drivers.dataSource("dataforseo_serp", { byo });
  const [config] = await tx
    .select()
    .from(gridConfigs)
    .where(and(eq(gridConfigs.orgId, actor.orgId), eq(gridConfigs.kind, "site_rank"), eq(gridConfigs.siteId, p.site.id)));
  const showMoney = roleHasPermission(actor.role, "geogrid:cost");
  const billing = showMoney ? await getGridBilling(tx, actor.orgId) : null;
  const unit = billing ? rankPrice({ keywords: 1, schedule: "daily", markupPercent: billing.markupPercent, byo: false }).perCheckUsd : 0;
  const pricing: RankView["pricing"] = billing
    ? { perKeywordUsd: byo || source !== "live" ? 0 : unit, listPerKeywordUsd: unit, checksPerMonth: { daily: SEO_RANK.checksPerMonth.daily, weekly: SEO_RANK.checksPerMonth.weekly }, byo }
    : null;
  const base = { source, pricing, maxKeywords: SEO_RANK.maxKeywords };
  if (!config) return { tracker: null, quote: null, ...base, checks: [], keywords: [], pending: false, failed: null };

  const since = new Date(now.getTime() - SEO_RANK.historyDaysMax * 86_400_000);
  const checkRows = await tx
    .select()
    .from(siteRankChecks)
    .where(and(eq(siteRankChecks.orgId, actor.orgId), eq(siteRankChecks.configId, config.id), eq(siteRankChecks.dataSource, source), gte(siteRankChecks.createdAt, since)))
    .orderBy(desc(siteRankChecks.createdAt))
    .limit(200);
  const readingSince = new Date(now.getTime() - days * 86_400_000);
  const readings = await tx
    .select({ keyword: gridRuns.keyword, at: gridRuns.finishedAt, created: gridRuns.createdAt, position: gridPoints.organicRank, url: gridPoints.organicUrl })
    .from(gridRuns)
    .innerJoin(gridPoints, eq(gridPoints.runId, gridRuns.id))
    .where(and(eq(gridRuns.orgId, actor.orgId), eq(gridRuns.configId, config.id), eq(gridRuns.status, "done"), eq(gridRuns.dataSource, source), gte(gridRuns.createdAt, readingSince)))
    .orderBy(gridRuns.createdAt);

  // One reading per keyword per UTC day: the last one of the day.
  const perKeyword = new Map<string, Map<string, { position: number | null; url: string | null }>>();
  for (const r of readings) {
    const d = day(r.at ?? r.created);
    const m = perKeyword.get(r.keyword) ?? new Map();
    m.set(d, { position: finite(r.position), url: shownPageUrl(r.url) });
    perKeyword.set(r.keyword, m);
  }
  const keywords = config.keywords.map((keyword) => {
    const hist = [...(perKeyword.get(keyword) ?? new Map<string, { position: number | null; url: string | null }>()).entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const toReading = (e: [string, { position: number | null; url: string | null }] | undefined) => (e ? { date: e[0], position: e[1].position, url: e[1].url } : null);
    const latest = toReading(hist[hist.length - 1]);
    const previous = toReading(hist[hist.length - 2]);
    const change = latest?.position != null && previous?.position != null ? previous.position - latest.position : null;
    return { keyword, latest, previous, change, history: hist.map(([date, v]) => ({ date, position: v.position })) };
  });

  let quote: RankView["quote"] = null;
  if (billing) {
    const schedule = config.rankSchedule ?? "daily";
    const list = rankPrice({ keywords: config.keywords.length, schedule, markupPercent: billing.markupPercent, byo: false });
    const charged = byo || source !== "live" ? { perCheckUsd: 0, projectedMonthlyUsd: 0 } : list;
    const spent = await monthToDateUsd(tx, actor.orgId, now);
    const remaining = billing.monthlyBudgetUsd - spent;
    quote = {
      perCheckUsd: charged.perCheckUsd,
      projectedMonthlyUsd: charged.projectedMonthlyUsd,
      listPerCheckUsd: list.perCheckUsd,
      listMonthlyUsd: list.projectedMonthlyUsd,
      byo,
      source,
      balanceUsd: await availableCreditUsd(tx, actor.orgId, now),
      remainingBudgetUsd: remaining,
      wouldExceed: !byo && source === "live" && charged.perCheckUsd > remaining + 1e-9,
    };
  }
  const newest = checkRows[0];
  return {
    tracker: {
      keywords: config.keywords,
      city: config.searchLocationName,
      countryIso: config.countryIso ?? "",
      schedule: config.rankSchedule ?? "daily",
      active: config.active,
      nextRunAt: config.active && config.rankSchedule ? (nextScheduledRunAt(config.rankSchedule, config.lastScheduledAt, now)?.toISOString() ?? null) : null,
    },
    quote,
    ...base,
    checks: checkRows.map((c) => ({
      checkId: c.id,
      date: c.createdAt.toISOString(),
      status: c.status,
      // The reason names the budget, credit or service limit: money text, only for roles with geogrid:cost.
      skipReason: showMoney ? c.skipReason : null,
      sovPercent: finite(c.sovPercent),
      sovBasis: c.sovBasis,
      sovCounted: c.sovCounted,
      keywordCount: c.keywordCount,
      resultsMissing: c.resultsMissing,
    })),
    keywords,
    pending: checkRows.some((c) => c.status === "running"),
    failed: newest?.status === "failed" ? { checkId: newest.id, date: newest.createdAt.toISOString() } : null,
  };
}

/**
 * Stored readings per keyword for the change report: one reading per keyword per UTC day (the last of the day), oldest first,
 * from `since` on (not clamped: a weekly tracker has one reading a week). Reads only; no price, credit or budget lookups.
 * Null when the site has no rank tracker.
 */
export async function loadKeywordReadings(
  tx: Tx,
  actor: Actor,
  p: { site: { id: string }; drivers: DriverRegistry; since: Date },
): Promise<{ keyword: string; history: { date: string; position: number | null }[] }[] | null> {
  const byo = await hasByoKey(tx, actor.orgId);
  const source = p.drivers.dataSource("dataforseo_serp", { byo });
  const [config] = await tx
    .select()
    .from(gridConfigs)
    .where(and(eq(gridConfigs.orgId, actor.orgId), eq(gridConfigs.kind, "site_rank"), eq(gridConfigs.siteId, p.site.id)));
  if (!config) return null;
  const readings = await tx
    .select({ keyword: gridRuns.keyword, at: gridRuns.finishedAt, created: gridRuns.createdAt, position: gridPoints.organicRank })
    .from(gridRuns)
    .innerJoin(gridPoints, eq(gridPoints.runId, gridRuns.id))
    .where(and(eq(gridRuns.orgId, actor.orgId), eq(gridRuns.configId, config.id), eq(gridRuns.status, "done"), eq(gridRuns.dataSource, source), gte(gridRuns.createdAt, p.since)))
    .orderBy(gridRuns.createdAt);
  const perKeyword = new Map<string, Map<string, number | null>>();
  for (const r of readings) {
    const m = perKeyword.get(r.keyword) ?? new Map<string, number | null>();
    m.set(day(r.at ?? r.created), finite(r.position));
    perKeyword.set(r.keyword, m);
  }
  return config.keywords.map((keyword) => ({
    keyword,
    history: [...(perKeyword.get(keyword) ?? new Map<string, number | null>()).entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([date, position]) => ({ date, position })),
  }));
}
