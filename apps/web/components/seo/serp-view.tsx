"use client";
import { useTranslations } from "next-intl";
import { ownPositionText } from "../../lib/seo-lists";
import { TableWrap, tdClass, thClass } from "../page-parts";
import { TrackKeyword } from "../performance/track-keyword";
import { KeyHelp } from "../rank-tracking/sample-key-help";
import type { Tr } from "../../lib/seo-keywords";
import { usePollWhile } from "./poll";

export type SerpItem = { kind?: "local_pack" | "organic"; rank: number; title: string | null; domain?: string | null; url?: string | null };
export type SerpRun = {
  keyword: string;
  status: "queued" | "running" | "done" | "failed";
  dataSource: "fixture" | "sandbox" | "live";
  error: string | null;
  createdAt: string;
  locationId: string | null;
  countryIso: string;
  searched: { kind: "location" | "country"; locationName: string | null } | null;
  result: { items: SerpItem[]; own: { localPackRank: number | null; organicRank: number | null } | null } | null;
};

/** One stored Google results check: the map pack, the top 10, where the client is, and Track. */
export function SerpView({
  run,
  trackLocations,
  trackPrice,
}: {
  run: SerpRun;
  /** Locations of the workspace for Track; null when the role cannot manage. */
  trackLocations: { id: string; title: string; addressSummary?: string | null; phone?: string | null }[] | null;
  /** The per-check price line for Track, already formatted; null for roles without geogrid:cost. */
  trackPrice: string | null;
}) {
  const t = useTranslations("seoKeywords");
  const waiting = run.status === "queued" || run.status === "running";
  const gaveUp = usePollWhile(waiting);

  if (waiting) {
    return (
      <div role="status" className="rounded-panel border border-border bg-card p-4 text-sm text-muted-foreground">
        {gaveUp ? t("serp.stillWorking") : t("serp.searching")}
      </div>
    );
  }
  if (run.status === "failed") {
    return (
      <p role="alert" className="text-sm font-medium text-bad">
        {run.error === "no_results" ? t("serp.noResults") : t("serp.failed")}
      </p>
    );
  }
  const items = run.result?.items ?? [];
  const pack = items.filter((i) => i.kind === "local_pack").sort((a, b) => a.rank - b.rank);
  const organic = items.filter((i) => i.kind === "organic").sort((a, b) => a.rank - b.rank);
  const own = run.result?.own ?? null;
  const ordered = trackLocations ? [...trackLocations].sort((a, b) => Number(b.id === run.locationId) - Number(a.id === run.locationId)) : [];

  return (
    <section aria-label={t("serp.resultsFor", { keyword: run.keyword })} className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 className="font-display text-base font-bold text-foreground">{t("serp.resultsFor", { keyword: run.keyword })}</h2>
        <p className="text-sm text-muted-foreground">{t("serp.meta", { date: run.createdAt.slice(0, 10) })}</p>
        {run.dataSource !== "live" && (
          <p className="text-xs text-warn">
            {t("serp.sample")}
            <KeyHelp />
          </p>
        )}
        {run.searched && (
          <p data-testid="searched-place" className="text-sm text-muted-foreground">
            {run.searched.kind === "location" ? t("serp.searchedLocation", { name: run.searched.locationName ?? "" }) : t("serp.searchedCountry", { country: t(`countries.${run.countryIso}`) })}
          </p>
        )}
        {own && (
          <p data-testid="own-position" className="text-sm font-semibold text-foreground">
            {t("serp.you")}: {ownPositionText(own, t as unknown as Tr)}
          </p>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="font-display text-sm font-bold text-foreground">{t("serp.mapPack")}</h3>
        <ol aria-label={t("serp.mapPack")} className="flex flex-col divide-y divide-border rounded-panel border border-border bg-card">
          {pack.map((p) => (
            <li key={`${p.rank}-${p.title}`} className="flex flex-wrap items-baseline gap-x-3 px-4 py-2 text-sm">
              <span className="font-semibold text-foreground">{p.rank}</span>
              <span className="text-foreground">{p.title}</span>
              {p.domain && <span className="text-muted-foreground">{p.domain}</span>}
            </li>
          ))}
        </ol>
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="font-display text-sm font-bold text-foreground">{t("serp.top10")}</h3>
        <div className="hidden sm:block">
          <TableWrap>
            <table aria-label={t("serp.top10")} className="w-full border-collapse text-left">
              <thead>
                <tr>
                  <th scope="col" className={thClass}>{t("serp.rank")}</th>
                  <th scope="col" className={thClass}>{t("serp.title2")}</th>
                  <th scope="col" className={thClass}>{t("serp.domain")}</th>
                </tr>
              </thead>
              <tbody>
                {organic.map((o) => (
                  <tr key={o.rank}>
                    <td className={tdClass}>{o.rank}</td>
                    <td className={tdClass}>{o.title}</td>
                    <td className={tdClass}>{o.domain ?? t("serp.domainUnknown")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
        </div>
        <ol aria-label={t("serp.top10")} className="flex flex-col gap-2 sm:hidden">
          {organic.map((o) => (
            <li key={o.rank} className="flex flex-col gap-1 rounded-panel border border-border bg-card p-3 text-sm">
              <strong className="text-foreground">
                {o.rank}. {o.title}
              </strong>
              <span className="text-muted-foreground">{o.domain ?? t("serp.domainUnknown")}</span>
            </li>
          ))}
        </ol>
      </div>

      {ordered.length > 0 && (
        <div className="flex flex-col items-start gap-2 rounded-panel border border-border bg-card p-4">
          <h3 className="font-display text-sm font-bold text-foreground">{t("serp.trackHeading")}</h3>
          {trackPrice && <p data-testid="track-price" className="text-sm text-muted-foreground">{trackPrice}</p>}
          <TrackKeyword keyword={run.keyword} locations={ordered} />
        </div>
      )}
    </section>
  );
}
