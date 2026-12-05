"use client";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { seo_lists_refresh, seo_lists_remove, seo_lists_save } from "../../app/_generated/actions";
import { formatVolume, intentLabel, kdLabel, shortCity, type PriceEstimate } from "../../lib/seo-keywords";
import { listsHref, serpHref } from "../../lib/seo-lists";
import { TableWrap, tdClass, thClass } from "../page-parts";
import { TrackKeyword } from "../performance/track-keyword";
import { buttonClass, ErrorText, inputClass, secondaryButtonClass } from "../ui";
import { PriceAction } from "./price-action";
import { usePollWhile } from "./poll";

export type ListView = { id: string; workspaceId: string; locationId: string | null; name: string; countryIso: string; city: string | null };
export type ListKeyword = {
  keyword: string;
  metrics: { searchVolume?: number | null; cpc?: number | null; keywordDifficulty?: number | null; intent?: string; localVolume?: number | null } | null;
  metricsAt: string | null;
};
type Loc = { id: string; title: string; addressSummary?: string | null; phone?: string | null };

const cpcText = (n: number | null | undefined, none: string) => (n === null || n === undefined ? none : `$${n.toFixed(2)}`);

/** One keyword list: its numbers, per-row Google results and Track, remove, rename, delete, and Refresh numbers at its price. */
export function ListDetail({
  list,
  keywords,
  activeRun,
  refresh,
  trackPrice,
  canManage,
  locations,
}: {
  list: ListView;
  keywords: ListKeyword[];
  activeRun: { id: string; status: "queued" | "running" } | null;
  refresh: (PriceEstimate & { wouldExceed: boolean }) | null;
  /** The per-check price line for Track; null for roles without geogrid:cost. */
  trackPrice: string | null;
  canManage: boolean;
  locations: Loc[];
}) {
  const t = useTranslations("seoKeywords");
  const router = useRouter();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [name, setName] = useState(list.name);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const gaveUp = usePollWhile(!!activeRun);
  const none = t("labels.noData");
  const hasCity = !!list.city;
  const place = list.city ? shortCity(list.city) : t(`countries.${list.countryIso}`);
  // The list's own location first, then the rest of the workspace.
  const ordered = [...locations].sort((a, b) => Number(b.id === list.locationId) - Number(a.id === list.locationId));

  const fail = (r: { error: { code: string; message: string } }) => setError(r.error.message);
  async function removePicked() {
    setBusy(true);
    setError(null);
    const r = await seo_lists_remove({ listId: list.id, keywords: [...picked] });
    setBusy(false);
    if (!r.ok) return fail(r);
    setPicked(new Set());
    router.refresh();
  }
  async function rename() {
    setBusy(true);
    setError(null);
    const r = await seo_lists_save({ workspaceId: list.workspaceId, listId: list.id, keywords: [], rename: name });
    setBusy(false);
    if (!r.ok) return fail(r);
    router.refresh();
  }
  async function deleteList() {
    if (!window.confirm(t("lists.confirmDelete"))) return;
    setBusy(true);
    const r = await seo_lists_remove({ listId: list.id });
    setBusy(false);
    if (!r.ok) return fail(r);
    router.push(listsHref({ ws: list.workspaceId }));
    router.refresh();
  }
  const toggle = (k: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });
  const googleHref = (k: string) => serpHref({ keyword: k, countryIso: list.countryIso, ws: list.workspaceId, location: list.locationId ?? undefined });
  const updated = (k: ListKeyword) => (k.metricsAt ? k.metricsAt.slice(0, 10) : t("lists.never"));
  const numbers = (k: ListKeyword) => ({
    local: formatVolume(k.metrics?.localVolume, t),
    national: formatVolume(k.metrics?.searchVolume, t),
    kd: k.metrics?.keywordDifficulty == null ? none : `${k.metrics.keywordDifficulty} ${kdLabel(k.metrics.keywordDifficulty, t)}`,
    intent: k.metrics ? intentLabel(k.metrics.intent ?? "unknown", t) : none,
    cpc: cpcText(k.metrics?.cpc, none),
  });

  return (
    <section aria-label={list.name} className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <Link href={listsHref({ ws: list.workspaceId })} className="text-sm font-semibold text-brand-text underline underline-offset-2">
          {t("lists.all")}
        </Link>
        <h2 className="font-display text-lg font-bold text-foreground">{list.name}</h2>
        <p className="text-sm text-muted-foreground">
          {place} · {t("lists.count", { count: keywords.length })}
        </p>
      </div>

      {canManage && (
        <div className="flex flex-col gap-3 rounded-panel border border-border bg-card p-4">
          {activeRun ? (
            <div role="status" className="text-sm text-muted-foreground">
              {gaveUp ? t("lists.stillWorking") : t("lists.refreshing")}
            </div>
          ) : (
            <PriceAction
              price={refresh}
              label={t("lists.refresh")}
              busyLabel={t("lists.refreshing")}
              run={(maxChargeUsd) => seo_lists_refresh({ listId: list.id, maxChargeUsd }) as never}
            />
          )}
        </div>
      )}

      {trackPrice && keywords.length > 0 && (
        <p data-testid="track-price" className="text-xs text-muted-foreground">
          {trackPrice}
        </p>
      )}
      {keywords.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("lists.emptyList")}</p>
      ) : (
        <>
          <div className="hidden sm:block">
            <TableWrap>
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr>
                    {canManage && <th scope="col" className={thClass} />}
                    <th scope="col" className={thClass}>{t("lists.keyword")}</th>
                    {hasCity && <th scope="col" className={thClass}>{t("lists.localVolume", { city: place })}</th>}
                    <th scope="col" className={thClass}>{t("lists.nationalVolume")}</th>
                    <th scope="col" className={thClass}>{t("lists.difficulty")}</th>
                    <th scope="col" className={thClass}>{t("lists.intent")}</th>
                    <th scope="col" className={thClass}>{t("lists.cpc")}</th>
                    <th scope="col" className={thClass}>{t("lists.updated")}</th>
                    <th scope="col" className={thClass} />
                  </tr>
                </thead>
                <tbody>
                  {keywords.map((k) => {
                    const n = numbers(k);
                    return (
                      <tr key={k.keyword}>
                        {canManage && (
                          <td className={tdClass}>
                            <input type="checkbox" aria-label={t("lists.select", { keyword: k.keyword })} checked={picked.has(k.keyword)} onChange={() => toggle(k.keyword)} />
                          </td>
                        )}
                        <td className={tdClass}>{k.keyword}</td>
                        {hasCity && <td className={tdClass}>{n.local}</td>}
                        <td className={tdClass}>{n.national}</td>
                        <td className={tdClass}>{n.kd}</td>
                        <td className={tdClass}>{n.intent}</td>
                        <td className={tdClass}>{n.cpc}</td>
                        <td className={tdClass}>{updated(k)}</td>
                        <td className={tdClass}>
                          <div className="flex flex-col items-start gap-1">
                            <Link href={googleHref(k.keyword)} className="text-sm font-semibold text-brand-text underline underline-offset-2">
                              {t("lists.googleResults")}
                            </Link>
                            {canManage && <TrackKeyword keyword={k.keyword} locations={ordered} />}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </TableWrap>
          </div>
          <ul className="flex flex-col gap-2 sm:hidden">
            {keywords.map((k) => {
              const n = numbers(k);
              return (
                <li key={k.keyword} className="flex flex-col gap-1 rounded-panel border border-border bg-card p-3 text-sm">
                  <label className="flex items-center gap-2">
                    {canManage && <input type="checkbox" aria-label={t("lists.select", { keyword: k.keyword })} checked={picked.has(k.keyword)} onChange={() => toggle(k.keyword)} />}
                    <strong className="text-foreground">{k.keyword}</strong>
                  </label>
                  {hasCity && <span className="text-muted-foreground">{t("lists.localVolume", { city: place })}: {n.local}</span>}
                  <span className="text-muted-foreground">{t("lists.nationalVolume")}: {n.national}</span>
                  <span className="text-muted-foreground">{t("lists.difficulty")}: {n.kd}</span>
                  <span className="text-muted-foreground">{t("lists.intent")}: {n.intent}</span>
                  <span className="text-muted-foreground">{t("lists.cpc")}: {n.cpc}</span>
                  <span className="text-muted-foreground">{t("lists.updated")}: {updated(k)}</span>
                  <Link href={googleHref(k.keyword)} className="font-semibold text-brand-text underline underline-offset-2">
                    {t("lists.googleResults")}
                  </Link>
                  {canManage && <TrackKeyword keyword={k.keyword} locations={ordered} />}
                </li>
              );
            })}
          </ul>
        </>
      )}

      {canManage && (
        <div className="flex flex-wrap items-end gap-3">
          <button type="button" className={secondaryButtonClass} disabled={busy || picked.size === 0} onClick={removePicked}>
            {t("lists.remove")}
          </button>
          <label className="flex flex-col gap-1 text-sm font-semibold text-foreground">
            {t("lists.rename")}
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} className={inputClass} />
          </label>
          <button type="button" className={buttonClass} disabled={busy || !name.trim() || name === list.name} onClick={rename}>
            {t("lists.renameSave")}
          </button>
          <button type="button" className={secondaryButtonClass} disabled={busy} onClick={deleteList}>
            {t("lists.deleteList")}
          </button>
        </div>
      )}
      <ErrorText message={error} />
    </section>
  );
}
