import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { roleHasPermission, type locationsList, type seoListsGet, type seoPlannerGet, type workspacesList } from "@opengmb/core";
import { PlannerForm } from "../../../../components/seo/planner-form";
import { PlannerMatrix, PlannerSave } from "../../../../components/seo/planner-matrix";
import { SeoStaffMessages } from "../../../../components/seo/staff-messages";
import { buttonClass, EmptyState, inputClass, PageHeader, linkClass } from "../../../../components/ui";
import { actorContextFor } from "../../../../lib/auth";
import { requireUser } from "../../../../lib/guard";
import { currentScope } from "../../../../lib/scope-server";
import { usd } from "../../../../lib/rank-tracking";
import { countryFromAddress, SEO_COUNTRIES, type PriceEstimate } from "../../../../lib/seo-keywords";
import { plannerChargedPrice, plannerHref, plannerState, plannerStateText } from "../../../../lib/seo-planner";
import { locations_list, seo_lists_get, seo_planner_get, workspaces_list } from "../../../_generated/actions";

type Handler<T extends { handler: (...a: never[]) => unknown }> = Awaited<ReturnType<T["handler"]>>;
type Search = { ws?: string; location?: string; country?: string };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v: string | undefined) => (v && UUID.test(v) ? v : undefined);

export default async function SeoPlannerPage({ searchParams }: { searchParams: Promise<Search> }) {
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
  const scope = await currentScope(sp.ws);
  const workspaceId = (workspaces.find((w) => w.id === scope.workspaceId) ?? workspaces[0])?.id;

  const header = <PageHeader title={t("planner.title")} description={t("planner.description")} />;
  const empty = (
    <div className="flex flex-col gap-5">
      {header}
      <EmptyState title={t("planner.emptyTitle")}>
        {t("planner.emptyHint")}{" "}
        <Link href="/locations" className={linkClass}>
          {t("planner.goLocations")}
        </Link>
      </EmptyState>
    </div>
  );
  if (!workspaceId) return empty;

  const locRes = await locations_list({ workspaceId, status: "active" });
  const locs = locRes.ok ? (locRes.data as Handler<typeof locationsList>).locations : [];
  const location = locs.find((l) => l.id === uuid(sp.location)) ?? locs[0];
  if (!location) return empty;
  const locationTitle = location.title ?? location.name;
  const country = (SEO_COUNTRIES as readonly string[]).includes(sp.country ?? "") ? (sp.country as (typeof SEO_COUNTRIES)[number]) : countryFromAddress(location.addressSummary);
  const countryName = t(`countries.${country}`);

  const res = await seo_planner_get({ locationId: location.id, countryIso: country });
  const data = res.ok ? (res.data as Handler<typeof seoPlannerGet>) : null;
  const latest = data?.latest ?? null;
  const states = plannerState(latest, { pending: !!data?.pending, failed: !!data?.failed });
  const stateText = states
    .map((s) => (s.kind === "never" && !canManage ? t("planner.state.neverReadOnly") : plannerStateText(s, t as never, { country: t(`countries.${latest?.countryIso ?? country}`), tc: canCost ? (tc as never) : null, price: canCost ? plannerChargedPrice(latest, usd) : undefined })))
    .filter(Boolean)
    .join(" ");
  const example = latest?.cells.find((c) => c.sent)?.keyword ?? data?.selection?.keywords[0] ?? t("planner.exampleFallback");

  let lists: { id: string; name: string }[] = [];
  if (canManage && latest) {
    const listsRes = await seo_lists_get({ workspaceId });
    lists = listsRes.ok ? (listsRes.data as Handler<typeof seoListsGet>).lists.filter((l) => l.countryIso === latest.countryIso && !l.city).map((l) => ({ id: l.id, name: l.name })) : [];
  }

  const sel = data?.selection ?? null;
  const quote = data?.quote ? (data.quote as unknown as PriceEstimate & { wouldExceed: boolean }) : null;
  const body = (
    <>
      {workspaces.length > 1 && (
        <nav aria-label={t("page.workspaceLabel")} className="flex flex-wrap gap-2">
          {workspaces.map((w) => (
            <Link key={w.id} href={plannerHref({ ws: w.id })} aria-current={w.id === workspaceId ? "page" : undefined} className={w.id === workspaceId ? "rounded-control bg-muted px-3 py-1 text-sm font-semibold text-foreground" : "rounded-control px-3 py-1 text-sm text-brand-text underline underline-offset-2"}>
              {w.name}
            </Link>
          ))}
        </nav>
      )}
      <form method="get" action="/seo/planner" aria-label={t("planner.locationLabel")} className="flex flex-wrap items-end gap-3">
        <input type="hidden" name="ws" value={workspaceId} />
        <label className="flex flex-col gap-1 text-sm font-semibold text-foreground">
          {t("planner.locationLabel")}
          <select name="location" defaultValue={location.id} className={inputClass}>
            {locs.map((l) => (
              <option key={l.id} value={l.id}>
                {l.title ?? l.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm font-semibold text-foreground">
          {t("planner.countryLabel")}
          <select name="country" defaultValue={country} className={inputClass}>
            {SEO_COUNTRIES.map((c) => (
              <option key={c} value={c}>
                {t(`countries.${c}`)}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" className={buttonClass}>
          {t("planner.show")}
        </button>
      </form>
      <p data-testid="planner-explainer" className="max-w-3xl text-sm text-foreground">
        {t("planner.explainer", { country: countryName, example })}
      </p>
      {!data && <p className="text-sm text-bad">{res.ok ? "" : res.error.message}</p>}
      {data && canManage && (
        <PlannerForm
          key={`${location.id}|${country}|${latest?.runId ?? ""}|${sel?.keywords.length ?? 0}`}
          locationId={location.id}
          countryIso={country}
          selected={sel?.services ?? []}
          seedServices={[...data.seeds.services, ...data.seeds.categories]}
          cities={sel?.cities ?? []}
          unmatched={data.seeds.serviceAreas.filter((a) => !a.match).map((a) => ({ placeName: a.placeName, candidates: a.candidates }))}
          initialQuote={quote}
          initialCounts={sel ? { cells: sel.cells.length, notChecked: sel.cells.filter((c) => !c.sent).length } : null}
          working={!!data.pending}
          sample={!!quote && quote.source !== "live" && !quote.byo}
        />
      )}
      {data && !canManage && <p className="text-sm text-muted-foreground">{t("planner.readOnly")}</p>}
      {stateText && (
        <p role="status" data-testid="planner-state" className="text-sm text-foreground">
          {stateText}
        </p>
      )}
      {data && !canManage && !latest && (
        <p className="text-sm text-muted-foreground">
          <Link href="/seo/keywords" className={linkClass}>
            {t("planner.openResearch")}
          </Link>
        </p>
      )}
      {latest && (
        <>
          <PlannerMatrix services={latest.services} cities={latest.cities} cells={latest.cells} country={t(`countries.${latest.countryIso}`)} location={canManage ? { id: location.id, title: locationTitle } : null} />
          <p data-testid="planner-checked" className="text-xs text-muted-foreground">
            {t("planner.checkedOn", { date: (latest.completedAt ?? latest.createdAt).slice(0, 10) })}
          </p>
          {canManage && <PlannerSave workspaceId={workspaceId} locationId={location.id} countryIso={latest.countryIso} services={latest.services} cities={latest.cities} cells={latest.cells} lists={lists} />}
        </>
      )}
    </>
  );

  return (
    <div className="flex flex-col gap-5">
      {header}
      {canCost ? <SeoStaffMessages>{body}</SeoStaffMessages> : body}
    </div>
  );
}
