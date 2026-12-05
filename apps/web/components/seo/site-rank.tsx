"use client";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { seo_rank_check, seo_rank_save } from "../../app/_generated/actions";
import { sitesHref } from "../../lib/seo-sites";
import { sovNote, sovPoints, type RankData } from "../../lib/seo-rank";
import { LineChart } from "../line-chart";
import { buttonClass, destructiveButtonClass, EmptyState, ErrorText, linkClass, secondaryButtonClass } from "../ui";
import { usePollWhile } from "./poll";
import { RankKeywordCards } from "./rank-keyword-cards";
import { RankPriceLine, RankSetupForm } from "./rank-setup-form";

/**
 * The Rankings tab of a site: set-up (when there is no tracker), then the tracker's header and buttons, its state in words, the
 * share of voice over time, and one card per keyword. `canCost` roles also see the price; the staff-only messages are provided
 * around this component for them only.
 */
export function SiteRank({
  site,
  rank,
  stateText,
  lists,
  canManage,
  canCost,
}: {
  site: { id: string; workspaceId: string; domain: string; countryIso: string };
  rank: RankData;
  /** The state sentences, already written by the server (they depend on the role). */
  stateText: string;
  lists: { id: string; name: string; keywordCount: number }[];
  canManage: boolean;
  canCost: boolean;
}) {
  const t = useTranslations("seoKeywords");
  const router = useRouter();
  const gaveUp = usePollWhile(rank.pending);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const country = t(`countries.${site.countryIso}`);
  const sample = rank.source !== "live" && !rank.pricing?.byo;
  const tracker = rank.tracker;
  const back = (
    <Link href={sitesHref({ ws: site.workspaceId, site: site.id })} className={linkClass}>
      {t("sites.rank.backToOverview")}
    </Link>
  );

  async function act(name: string, run: () => Promise<{ ok: true } | { ok: false; error: { message: string } }>) {
    setBusy(name);
    setError(null);
    const r = await run();
    setBusy(null);
    if (!r.ok) return setError(r.error.message);
    router.refresh();
  }

  if (!tracker) {
    return (
      <section aria-label={t("sites.rank.title")} className="flex flex-col gap-4">
        <EmptyState title={t("sites.rank.emptyTitle")} action={canManage ? undefined : back}>
          {t("sites.rank.emptyHint", { max: rank.maxKeywords })}
          {!canManage && <p className="mt-2">{t("sites.rank.viewOnly")}</p>}
        </EmptyState>
        {canManage && (
          <div className="rounded-panel border border-border bg-card p-(--panel-p) shadow-card">
            <h2 className="mb-3 font-display text-lg font-bold text-foreground">{t("sites.rank.setup.title")}</h2>
            <RankSetupForm siteId={site.id} countryIso={site.countryIso} countryName={country} pricing={canCost ? rank.pricing : null} sample={sample} maxKeywords={rank.maxKeywords} lists={lists} />
          </div>
        )}
      </section>
    );
  }

  const points = sovPoints(rank.checks);
  const latestDone = rank.checks.find((c) => c.status === "done");
  const note = sovNote(latestDone, t as never);
  const q = rank.quote;
  return (
    <section aria-label={t("sites.rank.title")} className="flex flex-col gap-5">
      <div className="flex flex-col gap-3 rounded-panel border border-border bg-card p-4">
        <div className="flex flex-col gap-1 text-sm">
          <span data-testid="rank-where" className="font-semibold text-foreground">
            {tracker.city ?? t("sites.rank.header.country", { country })}
          </span>
          <span data-testid="rank-schedule" className="text-muted-foreground">
            {t(`sites.rank.header.${tracker.schedule}`)} · {t("sites.rank.header.keywords", { count: tracker.keywords.length })}
            {!tracker.active && ` · ${t("sites.rank.header.paused")}`}
          </span>
          {tracker.active && tracker.nextRunAt && <span className="text-muted-foreground">{t("sites.rank.header.next", { time: tracker.nextRunAt.slice(0, 16).replace("T", " ") })}</span>}
          {sample && <span className="text-xs text-muted-foreground">{t("sites.rank.header.sample")}</span>}
        </div>
        {canCost && rank.pricing && <RankPriceLine pricing={rank.pricing} keywords={tracker.keywords.length} schedule={tracker.schedule} sample={sample} />}
        {canManage && (
          <div className="flex flex-wrap gap-2">
            {tracker.active && (
              <button
                type="button"
                className={buttonClass}
                disabled={busy !== null || rank.pending || (!!q && q.wouldExceed)}
                onClick={() => act("check", () => seo_rank_check({ siteId: site.id, maxChargeUsd: q ? q.perCheckUsd : 0 }) as never)}
              >
                {busy === "check" || rank.pending ? t("sites.rank.actions.checking") : t("sites.rank.actions.checkNow")}
              </button>
            )}
            <button
              type="button"
              className={secondaryButtonClass}
              disabled={busy !== null}
              onClick={() => act("toggle", () => seo_rank_save({ siteId: site.id, active: !tracker.active, ...(tracker.active ? {} : { maxChargeUsd: q ? q.projectedMonthlyUsd : 0 }) }) as never)}
            >
              {tracker.active ? t("sites.rank.actions.pause") : t("sites.rank.actions.resume")}
            </button>
            <button type="button" className={secondaryButtonClass} disabled={busy !== null} aria-expanded={editing} onClick={() => setEditing((v) => !v)}>
              {t("sites.rank.actions.edit")}
            </button>
            <button
              type="button"
              className={destructiveButtonClass}
              disabled={busy !== null}
              onClick={() => {
                if (window.confirm(t("sites.rank.actions.confirmRemove"))) void act("remove", () => seo_rank_save({ siteId: site.id, removeTracker: true }) as never);
              }}
            >
              {t("sites.rank.actions.remove")}
            </button>
          </div>
        )}
        {canManage && editing && (
          <div className="flex flex-col gap-2 border-t border-border pt-3">
            <p className="text-xs text-muted-foreground">{t("sites.rank.actions.editHint")}</p>
            <RankSetupForm
              siteId={site.id}
              countryIso={site.countryIso}
              countryName={country}
              pricing={canCost ? rank.pricing : null}
              sample={sample}
              maxKeywords={rank.maxKeywords}
              lists={lists}
              edit={{ keywords: tracker.keywords, schedule: tracker.schedule }}
              onDone={() => setEditing(false)}
            />
          </div>
        )}
        <ErrorText message={error} />
      </div>

      {(stateText || rank.pending) && (
        <p role="status" data-testid="rank-state" className="text-sm text-foreground">
          {stateText}
          {rank.pending && gaveUp ? ` ${t("sites.stillWorking")}` : ""}
        </p>
      )}

      <section aria-label={t("sites.rank.sov.title")} className="flex flex-col gap-2">
        <h3 className="font-display text-base font-bold text-foreground">{t("sites.rank.sov.title")}</h3>
        {points.length > 0 ? (
          <>
            <p data-testid="rank-sov" className="font-display text-xl font-extrabold tabular-nums text-foreground">
              {t("sites.rank.sov.latest", { percent: points[points.length - 1]!.value })}
            </p>
            <LineChart id="rank-sov" label={t("sites.rank.sov.chartLabel")} points={points} unit="percent" />
          </>
        ) : (
          <p className="text-sm text-muted-foreground">{t("sites.rank.sov.empty")}</p>
        )}
        <p className="text-sm text-muted-foreground">{t("sites.rank.sov.definition")}</p>
        {note && <p className="text-sm text-muted-foreground">{note}</p>}
      </section>

      <section aria-label={t("sites.rank.keywords.title")} className="flex flex-col gap-2">
        <h3 className="font-display text-base font-bold text-foreground">{t("sites.rank.keywords.title")}</h3>
        <RankKeywordCards keywords={rank.keywords} />
      </section>
    </section>
  );
}
