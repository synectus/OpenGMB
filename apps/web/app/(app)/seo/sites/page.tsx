import Link from "next/link";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { roleHasPermission, SEO_COMPETITORS, type locationsList, type seoListsGet, type seoSitesGet, type workspacesList } from "@opengmb/core";
import { SiteForm } from "../../../../components/seo/site-form";
import { KeywordGap, type GapRowCard } from "../../../../components/seo/keyword-gap";
import { SiteCompetitors } from "../../../../components/seo/site-competitors";
import { SiteRank } from "../../../../components/seo/site-rank";
import { SiteOverview } from "../../../../components/seo/site-overview";
import { SeoStaffMessages } from "../../../../components/seo/staff-messages";
import { SiteTabs } from "../../../../components/seo/site-tabs";
import { EmptyState, PageHeader, linkClass } from "../../../../components/ui";
import { actorContextFor } from "../../../../lib/auth";
import { requireUser } from "../../../../lib/guard";
import { currentScope } from "../../../../lib/scope-server";
import { usd } from "../../../../lib/rank-tracking";
import { countryFromAddress, SEO_COUNTRIES, type PriceEstimate } from "../../../../lib/seo-keywords";
import { filterGap, gapStateText, gapStates } from "../../../../lib/seo-competitors";
import { trackPriceLine } from "../../../../lib/seo-track-price";
import { chargedPrice, hostFromWebsite, siteState, siteStateText, sitesHref, siteTab } from "../../../../lib/seo-sites";
import { rankStates, rankStateText, type RankData } from "../../../../lib/seo-rank";
import { locations_list, seo_lists_get, seo_sites_get, workspaces_list } from "../../../_generated/actions";

type Handler<T extends { handler: (...a: never[]) => unknown }> = Awaited<ReturnType<T["handler"]>>;
type Search = { ws?: string; site?: string; location?: string; website?: string; country?: string; tab?: string; gapSite?: string; gapShared?: string; all?: string };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v: string | undefined) => (v && UUID.test(v) ? v : undefined);

export default async function SeoSitesPage({ searchParams }: { searchParams: Promise<Search> }) {
  const t = await getTranslations("seoKeywords");
  const tc = await getTranslations("seoKeywordsCost");
  const { userId } = await requireUser();
  const { role } = await actorContextFor(userId);
  const sp = await searchParams;
  const canManage = roleHasPermission(role, "geogrid:manage");
  // Prices are agency numbers: client roles never see them (core refuses them too).
  const canCost = roleHasPermission(role, "geogrid:cost");

  const wsRes = await workspaces_list({});
  const workspaces = wsRes.ok ? (wsRes.data as Handler<typeof workspacesList>).workspaces.map((w) => ({ id: w.id, name: w.name })) : [];

  const siteId = uuid(sp.site);
  const tab = siteTab(sp.tab);
  const detailRes = siteId ? await seo_sites_get(tab === "competitors" ? { siteId, view: "competitors" } : tab === "rank" ? { siteId, view: "rank" } : { siteId }) : null;
  const detail = detailRes?.ok ? (detailRes.data as Handler<typeof seoSitesGet>) : null;

  const scope = await currentScope(sp.ws);
  const requestedWs = detail?.site?.workspaceId ?? scope.workspaceId ?? undefined;
  const workspaceId = (workspaces.find((w) => w.id === requestedWs) ?? workspaces[0])?.id;
  const header = <PageHeader title={t("sites.title")} description={t("sites.description")} />;
  const emptyNoWorkspace = (
    <div className="flex flex-col gap-5">
      {header}
      <EmptyState title={t("sites.empty")}>
        {t("sites.emptyHint")}{" "}
        <Link href="/locations" className={linkClass}>
          {t("sites.goLocations")}
        </Link>
      </EmptyState>
    </div>
  );
  if (!workspaceId) return emptyNoWorkspace;

  const indexRes = await seo_sites_get({ workspaceId });
  const sites = indexRes.ok ? (indexRes.data as Handler<typeof seoSitesGet>).sites : [];

  // "Open site" from a location: the same website already saved in this workspace opens that site, not a second form.
  const prefillHost = hostFromWebsite(sp.website);
  if (!detail && prefillHost) {
    const existing = sites.find((s) => s.domain === prefillHost);
    if (existing) redirect(sitesHref({ ws: workspaceId, site: existing.id }));
  }

  let locations: { id: string; title: string }[] = [];
  if (!detail?.site && canManage) {
    const locRes = await locations_list({ workspaceId, status: "active" });
    locations = locRes.ok ? (locRes.data as Handler<typeof locationsList>).locations.map((l) => ({ id: l.id, title: l.title ?? l.name })) : [];
  }
  const country = (SEO_COUNTRIES as readonly string[]).includes(sp.country ?? "") ? (sp.country as (typeof SEO_COUNTRIES)[number]) : countryFromAddress(null);
  const locationParam = locations.find((l) => l.id === uuid(sp.location))?.id;

  let main;
  if (detail?.site && tab === "rank" && detail.rank) {
    const { site } = detail;
    const rank = detail.rank as unknown as RankData;
    const listsRes = canManage && !rank.tracker ? await seo_lists_get({ workspaceId: site.workspaceId }) : null;
    const lists = listsRes?.ok ? (listsRes.data as Handler<typeof seoListsGet>).lists.map((l) => ({ id: l.id, name: l.name, keywordCount: l.keywordCount })) : [];
    const stateText = rankStates({ tracker: rank.tracker, checks: rank.checks, pending: rank.pending })
      .map((s) => rankStateText(s, t as never, { tc: canCost ? (tc as never) : null, nextRunAt: rank.tracker?.nextRunAt ?? null, price: canCost && rank.quote ? usd(rank.quote.perCheckUsd) : undefined }))
      .filter(Boolean)
      .join(" ");
    main = (
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <Link href={sitesHref({ ws: site.workspaceId })} className={`${linkClass} text-sm`}>
            {t("sites.all")}
          </Link>
          <h2 className="font-display text-lg font-bold text-foreground">{site.domain}</h2>
        </div>
        <SiteTabs workspaceId={site.workspaceId} siteId={site.id} active={tab} />
        <SiteRank site={site} rank={rank} stateText={stateText} lists={lists} canManage={canManage} canCost={canCost} />
      </div>
    );
  } else if (detail?.site && tab === "competitors" && detail.competitors) {
    const site = detail.site;
    const c = detail.competitors;
    const countryName = t(`countries.${site.countryIso}`);
    const siteNone = sp.gapSite === "none";
    const shared2 = sp.gapShared === "2";
    const base = { ws: workspaceId, site: site.id, tab: "competitors" };
    const latest = c.gap.latest;
    const all = latest ? filterGap(latest.rows, { siteNone, shared2 }) : [];
    const shown: GapRowCard[] = sp.all === "1" ? all : all.slice(0, SEO_COMPETITORS.rowsShown);
    const gapText = gapStates(latest, { pending: !!c.gap.pending, failed: !!c.gap.failed })
      .map((st) => gapStateText(st, t as never, canCost ? (tc as never) : null))
      .filter(Boolean)
      .join(" ");
    // Staff extras for the rows (SEO2's Save and Track): the lists of this client for the site's country, and the client's locations.
    let lists: { id: string; name: string }[] = [];
    let locs: { id: string; title: string; addressSummary?: string | null; phone?: string | null }[] = [];
    let trackPrice: string | null = null;
    if (canManage && latest && latest.rows.length > 0) {
      const [listsRes, locRes] = await Promise.all([seo_lists_get({ workspaceId }), locations_list({ workspaceId, status: "active" })]);
      lists = listsRes.ok ? (listsRes.data as Handler<typeof seoListsGet>).lists.filter((l) => l.countryIso === site.countryIso && (l.city ?? null) === null).map((l) => ({ id: l.id, name: l.name })) : [];
      locs = locRes.ok ? (locRes.data as Handler<typeof locationsList>).locations.map((l) => ({ id: l.id, title: l.title ?? l.name, addressSummary: l.addressSummary, phone: l.phone })) : [];
      trackPrice = canCost ? await trackPriceLine() : null;
    }
    const sug = c.suggestions;
    const sample = (q: { source: string; byo: boolean } | null) => !!q && q.source !== "live" && !q.byo;
    main = (
      <section aria-label={site.domain} className="flex flex-col gap-5">
        <div className="flex flex-col gap-1">
          <Link href={sitesHref({ ws: workspaceId })} className="text-sm font-semibold text-brand-text underline underline-offset-2">
            {t("sites.all")}
          </Link>
          <h2 className="font-display text-lg font-bold text-foreground">{site.domain}</h2>
          <p className="text-sm text-muted-foreground">{countryName}</p>
        </div>
        <SiteTabs workspaceId={workspaceId} siteId={site.id} active={tab} />
        <SiteCompetitors
          siteId={site.id}
          workspaceId={workspaceId}
          countryName={countryName}
          max={SEO_COMPETITORS.maxPerSite}
          list={c.list.map((x) => ({ domain: x.domain, source: x.source }))}
          suggestions={sug.latest ? sug.latest.items : null}
          suggestWorking={!!sug.pending}
          suggestFailed={!!sug.failed}
          suggestPrice={canManage && sug.quote ? (sug.quote as unknown as PriceEstimate & { wouldExceed: boolean }) : null}
          sample={sample(sug.quote)}
          canManage={canManage}
        />
        <KeywordGap
          siteId={site.id}
          workspaceId={workspaceId}
          countryIso={site.countryIso}
          countryName={countryName}
          canManage={canManage}
          hasCompetitors={c.list.length > 0}
          working={!!c.gap.pending}
          stateText={gapText}
          setChanged={c.gap.setChanged}
          price={canManage && c.gap.quote ? (c.gap.quote as unknown as PriceEstimate & { wouldExceed: boolean }) : null}
          sample={sample(c.gap.quote)}
          hasResult={!!latest}
          checkedOn={latest?.completedAt ? latest.completedAt.slice(0, 10) : null}
          against={latest ? latest.competitors.map((x) => x.domain) : []}
          competitors={latest ? latest.competitors.map((x) => x.domain) : []}
          rows={shown}
          total={latest ? latest.rows.length : 0}
          matching={all.length}
          filterHrefs={{
            siteNone: sitesHref({ ...base, gapSite: siteNone ? undefined : "none", gapShared: shared2 ? "2" : undefined }),
            shared2: sitesHref({ ...base, gapShared: shared2 ? undefined : "2", gapSite: siteNone ? "none" : undefined }),
            clear: sitesHref(base),
          }}
          filters={{ siteNone, shared2 }}
          showAllHref={sp.all !== "1" && all.length > shown.length ? sitesHref({ ...base, gapSite: siteNone ? "none" : undefined, gapShared: shared2 ? "2" : undefined, all: "1" }) : null}
          lists={lists}
          locations={locs}
          trackPrice={trackPrice}
        />
      </section>
    );
  } else if (detail?.site) {
    const { site, latest, pending, failed, quote } = detail;
    const states = siteState(latest, { pending: !!pending, failed: !!failed });
    const countryName = t(`countries.${site.countryIso}`);
    const stateText = states
      .map((state) => siteStateText(state, t as never, { country: countryName, tc: canCost ? (tc as never) : null, price: canCost ? chargedPrice(latest, usd) : undefined }))
      .filter(Boolean)
      .join(" ");
    main = (
      <SiteOverview
        tabs={<SiteTabs workspaceId={site.workspaceId} siteId={site.id} active="overview" />}
        site={site}
        result={latest ? { completedAt: latest.completedAt, overview: latest.overview, rankedKeywords: latest.rankedKeywords, topPages: latest.topPages } : null}
        working={!!pending}
        stateText={stateText}
        price={canManage && quote ? (quote as unknown as PriceEstimate & { wouldExceed: boolean }) : null}
        sample={!!quote && quote.source !== "live" && !quote.byo}
        canManage={canManage}
      />
    );
  } else {
    main = (
      <>
        {!canManage && <p className="text-sm text-muted-foreground">{t("sites.viewOnly")}</p>}
        {canManage && <SiteForm key={`${prefillHost}|${country}|${locationParam ?? ""}`} workspaceId={workspaceId} domain={prefillHost} countryIso={country} locationId={locationParam} prefilled={!!prefillHost} locations={locations} />}
        {sites.length === 0 ? (
          <EmptyState title={t("sites.empty")}>
            {t("sites.emptyHint")}{" "}
            <Link href="/locations" className={linkClass}>
              {t("sites.goLocations")}
            </Link>
          </EmptyState>
        ) : (
          <section aria-label={t("sites.title")} className="flex flex-col gap-2">
            <ul className="flex flex-col divide-y divide-border rounded-panel border border-border bg-card">
              {sites.map((s) => (
                <li key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-sm">
                  <Link href={sitesHref({ ws: workspaceId, site: s.id })} className="font-semibold text-brand-text underline underline-offset-2">
                    {s.domain}
                  </Link>
                  <span className="text-muted-foreground">{t(`countries.${s.countryIso}`)}</span>
                  <span className="text-muted-foreground">
                    {t("sites.colChecked")}: {s.lastCheckedAt ? s.lastCheckedAt.slice(0, 10) : t("sites.notChecked")}
                  </span>
                  {s.etv !== null && (
                    <span className="text-muted-foreground">
                      {t("sites.colVisits")}: {Math.round(s.etv).toLocaleString("en-US")}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}
      </>
    );
  }

  const body = (
    <>
      {workspaces.length > 1 && (
        <nav aria-label={t("sites.workspaceLabel")} className="flex flex-wrap gap-2">
          {workspaces.map((w) => (
            <Link key={w.id} href={sitesHref({ ws: w.id })} aria-current={w.id === workspaceId ? "page" : undefined} className={w.id === workspaceId ? "rounded-control bg-muted px-3 py-1 text-sm font-semibold text-foreground" : "rounded-control px-3 py-1 text-sm text-brand-text underline underline-offset-2"}>
              {w.name}
            </Link>
          ))}
        </nav>
      )}
      {main}
    </>
  );

  return (
    <div className="flex flex-col gap-5">
      {header}
      {canCost ? <SeoStaffMessages>{body}</SeoStaffMessages> : body}
    </div>
  );
}
