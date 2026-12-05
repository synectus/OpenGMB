import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { roleHasPermission, type locationsList, type seoListsGet, type workspacesList } from "@opengmb/core";
import { ListDetail } from "../../../../components/seo/list-detail";
import { SeoStaffMessages } from "../../../../components/seo/staff-messages";
import { primaryLinkButtonClass } from "../../../../components/page-parts";
import { EmptyState, PageHeader } from "../../../../components/ui";
import { actorContextFor } from "../../../../lib/auth";
import { requireUser } from "../../../../lib/guard";
import { currentScope } from "../../../../lib/scope-server";
import { shortCity } from "../../../../lib/seo-keywords";
import { listsHref } from "../../../../lib/seo-lists";
import { trackPriceLine } from "../../../../lib/seo-track-price";
import { locations_list, seo_lists_get, workspaces_list } from "../../../_generated/actions";

type Handler<T extends { handler: (...a: never[]) => unknown }> = Awaited<ReturnType<T["handler"]>>;
type Search = { ws?: string; list?: string };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v: string | undefined) => (v && UUID.test(v) ? v : undefined);

export default async function SeoListsPage({ searchParams }: { searchParams: Promise<Search> }) {
  const t = await getTranslations("seoKeywords");
  const { userId } = await requireUser();
  const { role } = await actorContextFor(userId);
  const sp = await searchParams;
  const canManage = roleHasPermission(role, "geogrid:manage");
  // Prices are agency numbers: client roles never see them (core refuses them too).
  const canCost = roleHasPermission(role, "geogrid:cost");
  // The same permission the sidebar asks for before it shows Keyword research.
  const keywordsLink = roleHasPermission(role, "geogrid:read") ? (
    <Link href="/seo/keywords" className={primaryLinkButtonClass}>
      {t("page.title")}
    </Link>
  ) : undefined;

  const wsRes = await workspaces_list({});
  const workspaces = wsRes.ok ? (wsRes.data as Handler<typeof workspacesList>).workspaces.map((w) => ({ id: w.id, name: w.name })) : [];

  const listId = uuid(sp.list);
  const detailRes = listId ? await seo_lists_get({ listId }) : null;
  const detail = detailRes?.ok ? (detailRes.data as Handler<typeof seoListsGet>) : null;

  const scope = await currentScope(sp.ws);
  const requestedWs = detail?.list?.workspaceId ?? scope.workspaceId ?? undefined;
  const workspaceId = (workspaces.find((w) => w.id === requestedWs) ?? workspaces[0])?.id;
  const header = <PageHeader title={t("lists.title")} description={t("lists.description")} />;
  if (!workspaceId) {
    return (
      <div className="flex flex-col gap-5">
        {header}
        <EmptyState title={t("lists.empty")} action={keywordsLink} />
      </div>
    );
  }

  const indexRes = await seo_lists_get({ workspaceId });
  const lists = indexRes.ok ? (indexRes.data as Handler<typeof seoListsGet>).lists : [];

  let locations: { id: string; title: string; addressSummary: string | null; phone: string | null }[] = [];
  if (detail?.list && canManage) {
    const locRes = await locations_list({ workspaceId: detail.list.workspaceId, status: "active" });
    locations = locRes.ok ? (locRes.data as Handler<typeof locationsList>).locations.map((l) => ({ id: l.id, title: l.title ?? l.name, addressSummary: l.addressSummary, phone: l.phone })) : [];
  }

  const body = (
    <>
      {workspaces.length > 1 && (
        <nav aria-label={t("lists.workspaceLabel")} className="flex flex-wrap gap-2">
          {workspaces.map((w) => (
            <Link key={w.id} href={listsHref({ ws: w.id })} aria-current={w.id === workspaceId ? "page" : undefined} className={w.id === workspaceId ? "rounded-control bg-muted px-3 py-1 text-sm font-semibold text-foreground" : "rounded-control px-3 py-1 text-sm text-brand-text underline underline-offset-2"}>
              {w.name}
            </Link>
          ))}
        </nav>
      )}
      {!canManage && <p className="text-sm text-muted-foreground">{t("lists.viewOnly")}</p>}
      {detail?.list ? (
        <ListDetail
          list={detail.list}
          keywords={detail.keywords as never}
          activeRun={detail.activeRun}
          refresh={detail.refresh as never}
          trackPrice={canCost && canManage ? await trackPriceLine() : null}
          canManage={canManage}
          locations={locations}
        />
      ) : lists.length === 0 ? (
        <EmptyState title={t("lists.empty")} action={keywordsLink}>
          {t("lists.emptyHint")}
        </EmptyState>
      ) : (
        <section aria-label={t("lists.title")} className="flex flex-col gap-2">
          <ul className="flex flex-col divide-y divide-border rounded-panel border border-border bg-card">
            {lists.map((l) => (
              <li key={l.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-sm">
                <Link href={listsHref({ ws: workspaceId, list: l.id })} className="font-semibold text-brand-text underline underline-offset-2">
                  {l.name}
                </Link>
                <span className="text-muted-foreground">{l.city ? shortCity(l.city) : t(`countries.${l.countryIso}`)}</span>
                <span className="text-muted-foreground">{t("lists.count", { count: l.keywordCount })}</span>
                <span className="text-muted-foreground">
                  {t("lists.colUpdated")}: {l.refreshedAt ? l.refreshedAt.slice(0, 10) : t("lists.never")}
                </span>
              </li>
            ))}
          </ul>
        </section>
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
