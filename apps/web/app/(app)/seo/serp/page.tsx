import { getTranslations } from "next-intl/server";
import { roleHasPermission, type geogridLocationCenter, type locationsList, type seoSerpGet, type workspacesList } from "@opengmb/core";
import { SeoStaffMessages } from "../../../../components/seo/staff-messages";
import { SerpForm } from "../../../../components/seo/serp-form";
import { SerpView } from "../../../../components/seo/serp-view";
import { Pill } from "../../../../components/page-parts";
import { EmptyState, ErrorText, PageHeader } from "../../../../components/ui";
import Link from "next/link";
import { actorContextFor } from "../../../../lib/auth";
import { requireUser } from "../../../../lib/guard";
import { currentScope } from "../../../../lib/scope-server";
import { SEO_COUNTRIES, type SeoCountry } from "../../../../lib/seo-keywords";
import { serpHref } from "../../../../lib/seo-lists";
import { trackPriceLine } from "../../../../lib/seo-track-price";
import { geogrid_locationCenter, locations_list, seo_serp_get, workspaces_list } from "../../../_generated/actions";

type Handler<T extends { handler: (...a: never[]) => unknown }> = Awaited<ReturnType<T["handler"]>>;
type Search = { keyword?: string; country?: string; ws?: string; location?: string; run?: string; domain?: string };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v: string | undefined) => (v && UUID.test(v) ? v : undefined);

export default async function SeoSerpPage({ searchParams }: { searchParams: Promise<Search> }) {
  const t = await getTranslations("seoKeywords");
  const { userId } = await requireUser();
  const { role } = await actorContextFor(userId);
  const sp = await searchParams;
  const canManage = roleHasPermission(role, "geogrid:manage");
  const canCost = roleHasPermission(role, "geogrid:cost");

  const wsRes = await workspaces_list({});
  const workspaces = wsRes.ok ? (wsRes.data as Handler<typeof workspacesList>).workspaces.map((w) => ({ id: w.id, name: w.name })) : [];

  const runId = uuid(sp.run);
  const runRes = runId ? await seo_serp_get({ runId }) : null;
  const open = runRes?.ok ? (runRes.data as Handler<typeof seoSerpGet>).run : null;

  const scope = await currentScope(sp.ws);
  const workspaceId = (workspaces.find((w) => w.id === (open?.workspaceId ?? scope.workspaceId ?? undefined)) ?? workspaces[0])?.id;
  const header = <PageHeader title={t("serp.title")} description={t("serp.description")} />;
  if (!workspaceId) {
    return (
      <div className="flex flex-col gap-5">
        {header}
        <EmptyState title={t("serp.historyEmpty")} />
      </div>
    );
  }

  const keyword = (sp.keyword ?? "").trim().slice(0, 80);
  const country = (SEO_COUNTRIES as readonly string[]).includes(sp.country ?? "") ? (sp.country as SeoCountry) : "US";
  const locationId = uuid(sp.location);

  let locations: { id: string; title: string; addressSummary: string | null; phone: string | null }[] = [];
  if (canManage || open?.locationId) {
    const locRes = await locations_list({ workspaceId, status: "active" });
    locations = locRes.ok ? (locRes.data as Handler<typeof locationsList>).locations.map((l) => ({ id: l.id, title: l.title ?? l.name, addressSummary: l.addressSummary, phone: l.phone })) : [];
  }
  // The client's website: typed, else read for free from the chosen location's Google profile.
  let domain = (sp.domain ?? "").trim().slice(0, 200);
  if (!domain && locationId && canManage) {
    const c = await geogrid_locationCenter({ locationId });
    domain = c.ok ? ((c.data as Handler<typeof geogridLocationCenter>).websiteDomain ?? "") : "";
  }

  const showForm = canManage && !open && !runRes;
  const quoteRes = showForm && canCost && keyword.length >= 2
    ? await seo_serp_get({ workspaceId, quote: { keyword, countryIso: country, locationId, targetDomain: domain || undefined } })
    : null;
  const price = quoteRes?.ok ? ((quoteRes.data as Handler<typeof seoSerpGet>).quote as never) : null;
  const quoted = quoteRes?.ok ? (quoteRes.data as Handler<typeof seoSerpGet>).quotePlace : null;
  const placeName = quoted?.kind === "location" ? quoted.locationName : null;
  // A location with no map centre cannot be searched from: say so, with the way to set one.
  const noCentre = !!locationId && !!quoteRes && !quoteRes.ok && /no map centre/.test(quoteRes.error.message);

  const histRes = await seo_serp_get({ workspaceId });
  const history = histRes.ok ? (histRes.data as Handler<typeof seoSerpGet>).history : [];

  const trackPrice = canCost && canManage && open ? await trackPriceLine() : null;

  const body = (
    <>
      {showForm && (
        <SerpForm workspaceId={workspaceId} keyword={keyword} countryIso={country} locationId={locationId} locationName={price ? (placeName ?? null) : null} targetDomain={domain} locations={locations.map((l) => ({ id: l.id, title: l.title }))} price={price} />
      )}
      {showForm && noCentre && (
        <p role="alert" className="text-sm font-medium text-bad">
          {t("serp.noCentre")}{" "}
          <Link href={`/locations/${locationId}/profile`} className="font-semibold text-brand-text underline underline-offset-2">
            {t("serp.setCentre")}
          </Link>
        </p>
      )}
      {runRes && !runRes.ok && <ErrorText message={`${runRes.error.code}: ${runRes.error.message}`} />}
      {open && (
        <>
          <SerpView
            run={{ keyword: open.keyword, status: open.status, dataSource: open.dataSource, error: open.error, createdAt: open.createdAt, locationId: open.locationId, countryIso: open.countryIso, searched: open.searched, result: open.result as never }}
            trackLocations={canManage ? locations : null}
            trackPrice={trackPrice}
          />
        </>
      )}
      {!open && !runRes && !keyword && <p className="text-sm text-muted-foreground">{t("serp.emptyHint")}</p>}
      <section aria-label={t("serp.history")} className="flex flex-col gap-2">
        <h2 className="font-display text-base font-bold text-foreground">{t("serp.history")}</h2>
        {history.length === 0 ? (
          <EmptyState title={t("serp.historyEmpty")} />
        ) : (
          <ul className="flex flex-col divide-y divide-border rounded-panel border border-border bg-card">
            {history.map((h) => (
              <li key={h.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-sm">
                <Link href={serpHref({ run: h.id, ws: workspaceId })} className="font-semibold text-brand-text underline underline-offset-2">
                  {h.keyword}
                </Link>
                <span className="text-muted-foreground">
                  {h.searched?.kind === "location" ? t("serp.searchedLocation", { name: h.searched.locationName ?? "" }) : t("serp.searchedCountry", { country: t(`countries.${h.countryIso}`) })}
                </span>
                <span className="text-muted-foreground">{h.createdAt.slice(0, 10)}</span>
                <Pill tone={h.status === "done" ? "good" : h.status === "failed" ? "bad" : "warn"}>{t(`history.status.${h.status}`)}</Pill>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );

  return (
    <div className="flex flex-col gap-5">
      {header}
      {canCost ? <SeoStaffMessages>{body}</SeoStaffMessages> : body}
    </div>
  );
}
