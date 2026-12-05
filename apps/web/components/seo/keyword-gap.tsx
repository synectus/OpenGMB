"use client";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { seo_competitors_run } from "../../app/_generated/actions";
import type { PriceEstimate } from "../../lib/seo-keywords";
import { cellText, siteText, type GapCellView } from "../../lib/seo-competitors";
import { formatVolume, kdLabel } from "../../lib/seo-keywords";
import { httpLink } from "../../lib/seo-sites";
import { TrackKeyword } from "../performance/track-keyword";
import { linkClass } from "../ui";
import { usePollWhile } from "./poll";
import { PriceAction } from "./price-action";
import { SaveToList, type ListChoice } from "./save-to-list";

export type GapRowCard = { keyword: string; searchVolume: number | null; difficulty: number | null; sitePosition: number | null; siteUrl: string | null; cells: GapCellView[] };

function ResultLink({ url, label }: { url: string | null; label: string }) {
  // A third-party URL is a link only when it parses as http or https.
  const u = url ? httpLink(url) : null;
  return u ? (
    <a href={u.href} className={linkClass} rel="noreferrer noopener" target="_blank">
      {label}
    </a>
  ) : (
    <>{label}</>
  );
}

/** The keyword gap of one site: the price and check button (staff), the state, the filters (links, free) and one card per keyword. */
export function KeywordGap({
  siteId,
  workspaceId,
  countryIso,
  countryName,
  canManage,
  hasCompetitors,
  working,
  stateText,
  setChanged,
  price,
  sample,
  hasResult,
  checkedOn,
  against,
  competitors,
  rows,
  total,
  matching,
  filterHrefs,
  filters,
  showAllHref,
  lists,
  locations,
  trackPrice,
}: {
  siteId: string;
  workspaceId: string;
  countryIso: string;
  countryName: string;
  canManage: boolean;
  hasCompetitors: boolean;
  working: boolean;
  stateText: string;
  setChanged: boolean;
  price: (PriceEstimate & { wouldExceed: boolean }) | null;
  sample: boolean;
  hasResult: boolean;
  checkedOn: string | null;
  against: string[];
  /** Domains of the run, in cell order. */
  competitors: string[];
  /** The rows to show, after the free filters and the first-100 cut. */
  rows: GapRowCard[];
  /** All stored rows. */
  total: number;
  /** Rows matching the filters. */
  matching: number;
  filterHrefs: { siteNone: string; shared2: string; clear: string };
  filters: { siteNone: boolean; shared2: boolean };
  showAllHref: string | null;
  lists: ListChoice[];
  locations: { id: string; title: string; addressSummary?: string | null; phone?: string | null }[];
  trackPrice: string | null;
}) {
  const t = useTranslations("seoKeywords");
  const gaveUp = usePollWhile(working);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const toggle = (k: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });
  const none = t("labels.noData");
  const anyFilter = filters.siteNone || filters.shared2;

  return (
    <section aria-label={t("sites.competitors.gapHeading")} className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h3 className="font-display text-base font-bold text-foreground">{t("sites.competitors.gapHeading")}</h3>
        <p className="text-sm text-muted-foreground">{t("sites.competitors.gapLabel", { country: countryName })}</p>
      </div>

      {canManage && (
        <div className="flex flex-col gap-3 rounded-panel border border-border bg-card p-4">
          {!hasCompetitors ? (
            <p className="text-sm text-muted-foreground">{t("sites.competitors.gapNeedsCompetitor")}</p>
          ) : working ? (
            <div role="status" className="text-sm text-muted-foreground">
              {gaveUp ? t("sites.competitors.gapStill") : t("sites.competitors.gapRunning")}
            </div>
          ) : (
            <PriceAction
              price={price}
              label={hasResult ? t("sites.competitors.gapAgain") : t("sites.competitors.gapBtn")}
              busyLabel={t("sites.competitors.gapRunning")}
              cachedKey="sites.cached"
              run={(maxChargeUsd) => seo_competitors_run({ siteId, kind: "gap", maxChargeUsd }) as never}
            />
          )}
          {sample && <p className="text-xs text-muted-foreground">{t("sites.sample")}</p>}
        </div>
      )}

      {stateText && (
        <p role="status" data-testid="gap-state" className="text-sm text-foreground">
          {stateText}
        </p>
      )}

      {hasResult && (
        <>
          {checkedOn && (
            <p data-testid="gap-checked" className="text-xs text-muted-foreground">
              {t("sites.competitors.checkedAgainst", { date: checkedOn, domains: against.join(", ") })}
            </p>
          )}
          {setChanged && (
            <p role="status" className="text-sm font-semibold text-foreground">
              {t("sites.competitors.setChanged")}
            </p>
          )}
          {total > 0 && (
            <nav aria-label={t("sites.competitors.gapHeading")} className="flex flex-wrap gap-2 text-sm">
              <Link href={filterHrefs.siteNone} aria-current={filters.siteNone ? "true" : undefined} className={filters.siteNone ? "rounded-control bg-muted px-3 py-1 font-semibold text-foreground" : `${linkClass} px-3 py-1`}>
                {t("sites.competitors.filterSiteNone")}
              </Link>
              <Link href={filterHrefs.shared2} aria-current={filters.shared2 ? "true" : undefined} className={filters.shared2 ? "rounded-control bg-muted px-3 py-1 font-semibold text-foreground" : `${linkClass} px-3 py-1`}>
                {t("sites.competitors.filterShared2")}
              </Link>
              {anyFilter && (
                <Link href={filterHrefs.clear} className={`${linkClass} px-3 py-1`}>
                  {t("sites.competitors.filterClear")}
                </Link>
              )}
            </nav>
          )}
          {total > 0 && (
            <p data-testid="gap-count" className="text-xs text-muted-foreground">
              {anyFilter ? t("sites.competitors.filtered", { shown: matching, total }) : t("sites.competitors.shown", { shown: rows.length, total: matching })}
            </p>
          )}
          {canManage && rows.length > 0 && (
            <div className="flex flex-col gap-2">
              {trackPrice && (
                <p data-testid="track-price" className="text-xs text-muted-foreground">
                  {trackPrice}
                </p>
              )}
              <SaveToList workspaceId={workspaceId} countryIso={countryIso} city={null} lists={lists} keywords={[...picked]} />
            </div>
          )}
          <ul data-testid="gap-rows" className="flex flex-col gap-2">
            {rows.map((r) => (
              <li key={r.keyword} className="flex flex-col gap-1 rounded-panel border border-border bg-card p-3 text-sm">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <strong className="flex items-start gap-2 break-words text-foreground">
                    {canManage && <input type="checkbox" className="mt-1" aria-label={t("sites.competitors.select", { keyword: r.keyword })} checked={picked.has(r.keyword)} onChange={() => toggle(r.keyword)} />}
                    {r.keyword}
                  </strong>
                  {canManage && (
                    <div className="min-w-0 max-w-full [&_select]:max-w-full">
                      <TrackKeyword keyword={r.keyword} locations={locations} />
                    </div>
                  )}
                </div>
                <span className="text-muted-foreground">
                  {t("sites.competitors.searches")}: {formatVolume(r.searchVolume, t as never)}
                </span>
                <span className="text-muted-foreground">
                  {t("sites.competitors.difficulty")}: {r.difficulty === null ? none : `${r.difficulty} ${kdLabel(r.difficulty, t as never)}`}
                </span>
                <span className="font-semibold text-foreground">
                  <ResultLink url={r.siteUrl} label={siteText(r, t as never)} />
                </span>
                <ul className="flex flex-col gap-0.5">
                  {r.cells.map((c, i) => (
                    <li key={competitors[i] ?? i} className="text-muted-foreground">
                      <span className="break-all">{competitors[i]}</span>: <ResultLink url={c.state === "ranks" ? c.url : null} label={cellText(c, t as never)} />
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
          {showAllHref && (
            <Link href={showAllHref} className={linkClass}>
              {t("sites.competitors.showAll", { total: matching })}
            </Link>
          )}
        </>
      )}
    </section>
  );
}
