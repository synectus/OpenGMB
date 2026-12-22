"use client";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { seo_sites_refresh, seo_sites_remove } from "../../app/_generated/actions";
import { formatVolume, kdLabel, type PriceEstimate } from "../../lib/seo-keywords";
import { bandRows, httpLink, sitesHref, type Bands } from "../../lib/seo-sites";
import { TableWrap, tdClass, thClass } from "../page-parts";
import { destructiveButtonClass, ErrorText, linkClass } from "../ui";
import { usePollWhile } from "./poll";
import { PriceAction } from "./price-action";
import { SiteIndexNow } from "./site-indexnow";

export type SiteView = { id: string; workspaceId: string; locationId: string | null; domain: string; countryIso: string };
export type SiteResult = {
  completedAt: string | null;
  overview: ({ etv: number; keywords: number; bands: Bands }) | null;
  rankedKeywords: { items: { keyword: string; position: number; searchVolume: number | null; url: string | null; etv: number | null; difficulty: number | null }[] } | null;
  topPages: { items: { url: string; etv: number; keywords: number; top3: number }[] } | null;
};

const num = (n: number | null | undefined, none: string) => (n === null || n === undefined ? none : Math.round(n).toLocaleString("en-US"));

function PageLink({ url }: { url: string | null }) {
  if (!url) return <>{"–"}</>;
  // DataForSEO gives third-party URLs: only http and https become a link, anything else stays plain text.
  const u = httpLink(url);
  if (!u) return <>{url}</>;
  const shown = `${u.pathname}${u.search}` || "/";
  return (
    <a href={u.href} className={linkClass} rel="noreferrer noopener" target="_blank">
      {shown}
    </a>
  );
}

/** One site: the price and the check button (staff), the state, the estimated visits, position bands, top keywords and top pages. */
export function SiteOverview({
  site,
  result,
  working,
  stateText,
  price,
  sample,
  canManage,
  tabs,
}: {
  site: SiteView;
  result: SiteResult | null;
  /** A check is queued or running. */
  working: boolean;
  /** One plain sentence for a site that has no result, or a partial one; "" when there is nothing to say. */
  stateText: string;
  price: (PriceEstimate & { wouldExceed: boolean }) | null;
  /** The numbers are sample data (no live DataForSEO source). */
  sample: boolean;
  canManage: boolean;
  /** The site tab bar, shown under the heading like on the other tabs. */
  tabs?: ReactNode;
}) {
  const t = useTranslations("seoKeywords");
  const router = useRouter();
  const gaveUp = usePollWhile(working);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const none = t("labels.noData");
  const country = t(`countries.${site.countryIso}`);
  const o = result?.overview ?? null;
  const keywords = result?.rankedKeywords?.items ?? [];
  const pages = result?.topPages?.items ?? [];
  const date = result?.completedAt ? result.completedAt.slice(0, 10) : null;

  async function remove() {
    if (!window.confirm(t("sites.confirmRemove"))) return;
    setBusy(true);
    const r = await seo_sites_remove({ siteId: site.id });
    setBusy(false);
    if (!r.ok) return setError(r.error.message);
    router.push(sitesHref({ ws: site.workspaceId }));
    router.refresh();
  }

  return (
    <section aria-label={site.domain} className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <Link href={sitesHref({ ws: site.workspaceId })} className={`${linkClass} text-sm`}>
          {t("sites.all")}
        </Link>
        <h2 className="font-display text-lg font-bold text-foreground">{site.domain}</h2>
        <p className="text-sm text-muted-foreground">
          {country}
          {site.locationId && (
            <>
              {" · "}
              <Link href={`/locations/${site.locationId}`} className={linkClass}>
                {t("sites.location2")}
              </Link>
            </>
          )}
        </p>
      </div>
      {tabs}

      {canManage && (
        <div className="flex flex-col gap-3 rounded-panel border border-border bg-card p-4">
          {working ? (
            <div role="status" className="text-sm text-muted-foreground">
              {gaveUp ? t("sites.stillWorking") : t("sites.checking")}
            </div>
          ) : (
            <PriceAction
              price={price}
              label={result ? t("sites.refresh") : t("sites.check")}
              busyLabel={t("sites.checking")}
              cachedKey="sites.cached"
              run={(maxChargeUsd) => seo_sites_refresh({ siteId: site.id, maxChargeUsd }) as never}
            />
          )}
          {sample && <p className="text-xs text-muted-foreground">{t("sites.sample")}</p>}
        </div>
      )}

      {canManage && <SiteIndexNow siteId={site.id} workspaceId={site.workspaceId} />}

      {stateText && (
        <p role="status" data-testid="site-state" className="text-sm text-foreground">
          {stateText}
        </p>
      )}

      {o && (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1 rounded-control border border-border bg-card p-4">
              <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t("sites.visits")}</span>
              <span data-testid="site-visits" className="font-display text-xl font-extrabold tabular-nums text-foreground">
                {num(o.etv, none)}
              </span>
              <span className="text-xs text-muted-foreground">{t("sites.visitsNote", { country })}</span>
            </div>
            <div className="flex flex-col gap-1 rounded-control border border-border bg-card p-4">
              <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t("sites.ranked")}</span>
              <span data-testid="site-ranked" className="font-display text-xl font-extrabold tabular-nums text-foreground">
                {num(o.keywords, none)}
              </span>
            </div>
          </div>
          <section aria-label={t("sites.bands")} className="flex flex-col gap-2">
            <h3 className="font-display text-base font-bold text-foreground">{t("sites.bands")}</h3>
            <ul className="flex flex-col gap-2">
              {bandRows(o.bands, t as never).map((b) => (
                <li key={b.key} className="grid grid-cols-[6rem_1fr_4rem] items-center gap-2 text-sm">
                  <span className="text-muted-foreground">{b.label}</span>
                  <span className="h-2 overflow-hidden rounded-control bg-muted" aria-hidden>
                    <span className="block h-full bg-brand" style={{ width: `${b.share}%` }} />
                  </span>
                  <span className="tabular-nums text-foreground">{b.count.toLocaleString("en-US")}</span>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}

      {keywords.length > 0 && (
        <section className="flex flex-col gap-2">
          <h3 className="font-display text-base font-bold text-foreground">{t("sites.topKeywords")}</h3>
          <div className="hidden sm:block">
            <TableWrap>
              <table aria-label={t("sites.topKeywords")} className="w-full border-collapse text-left">
                <thead>
                  <tr>
                    <th scope="col" className={thClass}>{t("sites.keyword")}</th>
                    <th scope="col" className={thClass}>{t("sites.position")}</th>
                    <th scope="col" className={thClass}>{t("sites.searches")}</th>
                    <th scope="col" className={thClass}>{t("sites.estVisits")}</th>
                    <th scope="col" className={thClass}>{t("lists.difficulty")}</th>
                    <th scope="col" className={thClass}>{t("sites.page")}</th>
                  </tr>
                </thead>
                <tbody>
                  {keywords.map((k) => (
                    <tr key={k.keyword}>
                      <td className={tdClass}>{k.keyword}</td>
                      <td className={tdClass}>{k.position}</td>
                      <td className={tdClass}>{formatVolume(k.searchVolume, t as never)}</td>
                      <td className={tdClass}>{num(k.etv, none)}</td>
                      <td className={tdClass}>{k.difficulty === null ? none : `${k.difficulty} ${kdLabel(k.difficulty, t as never)}`}</td>
                      <td className={tdClass}><PageLink url={k.url} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
          </div>
          <ul className="flex flex-col gap-2 sm:hidden">
            {keywords.map((k) => (
              <li key={k.keyword} className="flex flex-col gap-1 rounded-panel border border-border bg-card p-3 text-sm">
                <strong className="break-words text-foreground">{k.keyword}</strong>
                <span className="text-muted-foreground">{t("sites.position")}: {k.position}</span>
                <span className="text-muted-foreground">{t("sites.searches")}: {formatVolume(k.searchVolume, t as never)}</span>
                <span className="text-muted-foreground">{t("sites.estVisits")}: {num(k.etv, none)}</span>
                <span className="break-all"><PageLink url={k.url} /></span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {pages.length > 0 && (
        <section className="flex flex-col gap-2">
          <h3 className="font-display text-base font-bold text-foreground">{t("sites.topPages")}</h3>
          <div className="hidden sm:block">
            <TableWrap>
              <table aria-label={t("sites.topPages")} className="w-full border-collapse text-left">
                <thead>
                  <tr>
                    <th scope="col" className={thClass}>{t("sites.page")}</th>
                    <th scope="col" className={thClass}>{t("sites.estVisits")}</th>
                    <th scope="col" className={thClass}>{t("sites.pageKeywords")}</th>
                    <th scope="col" className={thClass}>{t("sites.inTop3")}</th>
                  </tr>
                </thead>
                <tbody>
                  {pages.map((p) => (
                    <tr key={p.url}>
                      <td className={tdClass}><PageLink url={p.url} /></td>
                      <td className={tdClass}>{num(p.etv, none)}</td>
                      <td className={tdClass}>{p.keywords.toLocaleString("en-US")}</td>
                      <td className={tdClass}>{p.top3.toLocaleString("en-US")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
          </div>
          <ul className="flex flex-col gap-2 sm:hidden">
            {pages.map((p) => (
              <li key={p.url} className="flex flex-col gap-1 rounded-panel border border-border bg-card p-3 text-sm">
                <span className="break-all"><PageLink url={p.url} /></span>
                <span className="text-muted-foreground">{t("sites.estVisits")}: {num(p.etv, none)}</span>
                <span className="text-muted-foreground">{t("sites.pageKeywords")}: {p.keywords.toLocaleString("en-US")}</span>
                <span className="text-muted-foreground">{t("sites.inTop3")}: {p.top3.toLocaleString("en-US")}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {date && (
        <p data-testid="site-checked" className="text-xs text-muted-foreground">
          {t("sites.checkedOn", { date })}
        </p>
      )}
      {canManage && (
        <div>
          <button type="button" className={destructiveButtonClass} disabled={busy} onClick={remove}>
            {t("sites.remove")}
          </button>
        </div>
      )}
      <ErrorText message={error} />
    </section>
  );
}
