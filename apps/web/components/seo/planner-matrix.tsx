"use client";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { cellText, matrixRows, totalText, type MatrixCell } from "../../lib/seo-planner";
import { TrackKeyword } from "../performance/track-keyword";
import { TableWrap, tdClass, thClass } from "../page-parts";
import { SaveToList, type ListChoice } from "./save-to-list";

export type PlannerViewCell = MatrixCell & { cpc: number | null; competition: "LOW" | "MEDIUM" | "HIGH" | null; trend: number[] };

const plain = (geotarget: string) => geotarget.split(",")[0] ?? geotarget;

/** The detail of one cell: what it measures, CPC, competition, the last 12 months, and Track (staff). */
function CellDetail({ cell, country, location }: { cell: PlannerViewCell; country: string; location: { id: string; title: string } | null }) {
  const t = useTranslations("seoKeywords");
  const none = t("labels.noData");
  const max = Math.max(1, ...cell.trend);
  return (
    <div className="flex flex-col gap-2 py-2 text-sm">
      <strong className="break-words text-foreground">{t("planner.cellTitle", { country, keyword: cell.keyword })}</strong>
      <span className="text-muted-foreground">
        {t("planner.cpc")}: {cell.cpc === null ? none : `$${cell.cpc.toFixed(2)}`}
      </span>
      <span className="text-muted-foreground">
        {t("planner.competition")}: {cell.competition ? t(`planner.level.${cell.competition}`) : none}
      </span>
      {cell.trend.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="text-muted-foreground">{t("planner.trend")}</span>
          <ul className="flex flex-col gap-0.5">
            {cell.trend.map((n, i) => (
              <li key={i} className="grid grid-cols-[3.5rem_1fr] items-center gap-2 text-xs tabular-nums">
                <span className="text-foreground">{n.toLocaleString("en-US")}</span>
                <span className="h-1.5 overflow-hidden rounded-control bg-muted" aria-hidden>
                  <span className="block h-full bg-brand" style={{ width: `${Math.round((n / max) * 100)}%` }} />
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {location && <TrackKeyword keyword={cell.keyword} locations={[location]} />}
    </div>
  );
}

/**
 * The matrix of the latest result: a table from md up (services as rows, cities as columns, totals), one card per service below
 * md. Every number is the monthly searches in the country for that exact phrase, never the searches made in the city.
 */
export function PlannerMatrix({
  services,
  cities,
  cells,
  country,
  location,
}: {
  services: string[];
  cities: string[];
  cells: PlannerViewCell[];
  country: string;
  /** Present for roles that can manage: shows Track in each cell. */
  location: { id: string; title: string } | null;
}) {
  const t = useTranslations("seoKeywords");
  const m = matrixRows(services, cities, cells);
  const detail = (row: (typeof m.rows)[number], i: number) => {
    const cell = row.cells[i]!;
    return cell.cell && cell.cell.sent ? <CellDetail cell={cells.find((c) => c.service === cell.cell!.service && c.city === cell.cell!.city)!} country={country} location={location} /> : null;
  };

  return (
    <section aria-label={t("planner.title")} className="flex flex-col gap-3">
      <div className="hidden md:block">
        <TableWrap>
          <table aria-label={t("planner.title")} className="w-full border-collapse text-left">
            <thead>
              <tr>
                <th scope="col" className={thClass}>{t("planner.service")}</th>
                {cities.map((c) => (
                  <th key={c} scope="col" className={thClass} title={c}>
                    {plain(c)}
                  </th>
                ))}
                <th scope="col" className={thClass}>{t("planner.allCities")}</th>
              </tr>
            </thead>
            <tbody>
              {m.rows.map((r) => (
                <tr key={r.service}>
                  <th scope="row" className={`${tdClass} text-left font-semibold`}>{r.service}</th>
                  {r.cells.map((c, i) => (
                    <td key={cities[i]} className={`${tdClass} tabular-nums`}>
                      {c.notChecked ? (
                        <span title={t("planner.notCheckedHint")} className="text-muted-foreground">{cellText(c.cell, t as never)}</span>
                      ) : (
                        <details>
                          <summary className="cursor-pointer">{cellText(c.cell, t as never)}</summary>
                          {detail(r, i)}
                        </details>
                      )}
                    </td>
                  ))}
                  <td className={`${tdClass} font-semibold tabular-nums`}>{totalText(r.total, t as never)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row" className={`${tdClass} text-left font-semibold`}>{t("planner.allServices")}</th>
                {m.columnTotals.map((n, i) => (
                  <td key={cities[i]} className={`${tdClass} font-semibold tabular-nums`}>{totalText(n, t as never)}</td>
                ))}
                <td className={`${tdClass} font-semibold tabular-nums`}>{totalText(m.grandTotal, t as never)}</td>
              </tr>
            </tfoot>
          </table>
        </TableWrap>
      </div>
      <ul className="flex flex-col gap-2 md:hidden" aria-label={t("planner.title")} data-testid="planner-cards">
        {m.rows.map((r, ri) => (
          <li key={r.service}>
            <details open={ri < 3} className="rounded-panel border border-border bg-card p-3">
              <summary className="flex cursor-pointer flex-wrap items-baseline justify-between gap-2 text-sm font-semibold text-foreground">
                <span className="min-w-0 break-words">{r.service}</span>
                <span className="tabular-nums">
                  {t("planner.allCities")}: {totalText(r.total, t as never)}
                </span>
              </summary>
              <ul className="mt-2 flex flex-col gap-1">
                {r.cells.map((c, i) => (
                  <li key={cities[i]}>
                    {c.notChecked ? (
                      <div className="grid grid-cols-[1fr_auto] gap-2 text-sm text-muted-foreground" title={t("planner.notCheckedHint")}>
                        <span className="min-w-0 break-words">{plain(cities[i]!)}</span>
                        <span>{cellText(c.cell, t as never)}</span>
                      </div>
                    ) : (
                      <details>
                        <summary className="grid cursor-pointer grid-cols-[1fr_auto] gap-2 text-sm text-foreground">
                          <span className="min-w-0 break-words">{plain(cities[i]!)}</span>
                          <span className="tabular-nums">{cellText(c.cell, t as never)}</span>
                        </summary>
                        {detail(r, i)}
                      </details>
                    )}
                  </li>
                ))}
              </ul>
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** "Save to a list": tick services and cities (default: those with any volume above 0); the sent phrases of the ticked cells go to a list of this country, without numbers. */
export function PlannerSave({
  workspaceId,
  locationId,
  countryIso,
  services,
  cities,
  cells,
  lists,
}: {
  workspaceId: string;
  locationId: string;
  countryIso: string;
  services: string[];
  cities: string[];
  cells: PlannerViewCell[];
  lists: ListChoice[];
}) {
  const t = useTranslations("seoKeywords");
  const positive = (f: (c: PlannerViewCell) => string) => new Set(cells.filter((c) => c.sent && (c.volume ?? 0) > 0).map(f));
  const [svc, setSvc] = useState<Set<string>>(() => positive((c) => c.service));
  const [cty, setCty] = useState<Set<string>>(() => positive((c) => c.city));
  const flip = (set: Set<string>, set2: (s: Set<string>) => void, v: string) => {
    const n = new Set(set);
    if (n.has(v)) n.delete(v);
    else n.add(v);
    set2(n);
  };
  const keywords = [...new Set(cells.filter((c) => c.sent && svc.has(c.service) && cty.has(c.city)).map((c) => c.keyword))].slice(0, 200);
  return (
    <section aria-label={t("planner.saveHeading")} className="flex flex-col gap-3">
      <h2 className="font-display text-base font-bold text-foreground">{t("planner.saveHeading")}</h2>
      <p className="text-xs text-muted-foreground">{t("planner.saveHint")}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <fieldset className="flex flex-col gap-1">
          <legend className="text-sm font-semibold text-foreground">{t("planner.saveServices")}</legend>
          {services.map((s) => (
            <label key={s} className="flex items-center gap-2 text-sm text-foreground">
              <input type="checkbox" checked={svc.has(s)} onChange={() => flip(svc, setSvc, s)} />
              <span className="break-words">{s}</span>
            </label>
          ))}
        </fieldset>
        <fieldset className="flex flex-col gap-1">
          <legend className="text-sm font-semibold text-foreground">{t("planner.saveCities")}</legend>
          {cities.map((c) => (
            <label key={c} className="flex items-center gap-2 text-sm text-foreground">
              <input type="checkbox" checked={cty.has(c)} onChange={() => flip(cty, setCty, c)} />
              <span title={c}>{plain(c)}</span>
            </label>
          ))}
        </fieldset>
      </div>
      <SaveToList workspaceId={workspaceId} countryIso={countryIso} city={null} locationId={locationId} lists={lists} keywords={keywords} />
    </section>
  );
}
