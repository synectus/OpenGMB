"use client";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Fragment, useState, useTransition } from "react";
import { locations_setStatus } from "../../app/_generated/actions";
import { Pill, StatusBadge, TableWrap, tdClass, thClass } from "../page-parts";
import { buttonClass, linkClass, secondaryButtonClass } from "../ui";
import { locationHref, ratingText, type ListRow } from "../../lib/locations";
import {
  bulkActions,
  keepVisible,
  tally,
  targetStatus,
  toggleAll,
  toggleOne,
  type BulkAction,
  type BulkResult,
} from "../../lib/locations-bulk";
import { LocationStatusToggle } from "./location-status-toggle";

export type TableRow = ListRow & {
  stats: {
    reviews: { total: number; avgRating: number | null };
    openChanges: number;
    suspensionOpen: boolean;
  } | null;
};

export function LocationsTable({
  rows,
  canManage,
  importHref,
}: {
  rows: TableRow[];
  canManage: boolean;
  importHref: string;
}) {
  const t = useTranslations("locations");
  const router = useRouter();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [done, setDone] = useState<{
    action: BulkAction;
    lines: { id: string; name: string; result: BulkResult["result"] }[];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const pageIds = rows.map((r) => r.id);
  const picked = keepVisible(selected, pageIds);
  const actions = bulkActions(rows, picked);
  const idsFor = (a: BulkAction) => actions.find((x) => x.action === a)?.ids ?? [];
  // A changed selection ends any open Remove confirm: it was about the old one.
  const select = (next: Set<string>) => {
    setConfirming(false);
    setSelected(next);
  };
  const run = (action: BulkAction) =>
    start(async () => {
      setError(null);
      setConfirming(false);
      const ids = idsFor(action);
      if (ids.length === 0) return; // nothing applies any more: never send an empty list
      const r = await locations_setStatus({ locationIds: ids, status: targetStatus(action) });
      if (!r.ok) {
        setError(`${r.error.code}: ${r.error.message}`);
        return;
      }
      const results = (r.data as { results: BulkResult[] }).results;
      const names = new Map(rows.map((x) => [x.id, x.name]));
      setDone({
        action,
        lines: results.map((x) => ({
          id: x.locationId,
          name: names.get(x.locationId) ?? x.locationId,
          result: x.result,
        })),
      });
      setSelected(new Set());
      router.refresh();
    });
  const lineText = (action: BulkAction, result: BulkResult["result"]) =>
    result === "updated"
      ? t(
          action === "activate" ? "bulkLineActivate" : "bulkLineRemove",
        )
      : result === "unchanged"
        ? t("bulkLineUnchanged")
        : result === "conflict"
          ? t("conflictMessage")
          : t("notFoundMessage");
  const counts = done
    ? tally(done.lines.map((l) => ({ locationId: l.id, result: l.result })))
    : null;
  const summary = counts
    ? [
        counts.updated > 0 && t("bulkUpdated", { count: counts.updated }),
        counts.unchanged > 0 && t("bulkUnchanged", { count: counts.unchanged }),
        counts.conflict > 0 && t("bulkConflict", { count: counts.conflict }),
        counts.not_found > 0 && t("bulkNotFound", { count: counts.not_found }),
      ]
        .filter(Boolean)
        .join(", ")
    : "";
  const allOnPage = pageIds.length > 0 && pageIds.every((id) => picked.has(id));
  const removeIds = idsFor("remove");
  const removeNames = rows.filter((r) => removeIds.includes(r.id)).map((r) => r.name);
  return (
    <div className="flex flex-col gap-3">
      {done && counts && (
        <div
          role="status"
          className="flex flex-col gap-2 rounded-control border border-border bg-card p-3 text-sm"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-semibold text-foreground">
              {t("bulkResultsTitle")}: {summary}
            </p>
            <button
              type="button"
              className={`${secondaryButtonClass} min-h-9 px-3`}
              onClick={() => setDone(null)}
            >
              {t("bulkDismiss")}
            </button>
          </div>
          <ul className="flex flex-col gap-1">
            {done.lines.map((l) => (
              <li
                key={l.id}
                className={
                  l.result === "conflict" || l.result === "not_found"
                    ? "text-bad"
                    : "text-muted-foreground"
                }
              >
                <span className="font-medium text-foreground">{l.name}</span>:{" "}
                {lineText(done.action, l.result)}
              </li>
            ))}
          </ul>
        </div>
      )}
    <TableWrap>
      <table className="w-full min-w-[860px] border-collapse text-sm">
        <caption className="sr-only">{t("caption")}</caption>
        <thead className="bg-muted text-left">
          <tr>
            {canManage && (
              <th scope="col" className={`${thClass} w-10`}>
                <input type="checkbox" aria-label={t("selectAllRows")} checked={allOnPage} onChange={() => select(toggleAll(pageIds, picked))} className="size-5 accent-primary" />
              </th>
            )}
            <th scope="col" className={thClass}>{t("colLocation")}</th>
            <th scope="col" className={thClass}>{t("colStatus")}</th>
            <th scope="col" className={thClass}>{t("colGroups")}</th>
            <th scope="col" className={thClass}>{t("colRating")}</th>
            <th scope="col" className={thClass}>{t("colOpenAlerts")}</th>
            <th scope="col" className={`${thClass} text-right`}>{t("colActions")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const inactive = r.status === "inactive";
            return (
              <Fragment key={r.id}>
                <tr className="border-t border-border">
                  {canManage && (
                    <td className={tdClass}>
                      <input type="checkbox" aria-label={t("selectRow", { name: r.name })} checked={picked.has(r.id)} onChange={() => select(toggleOne(r.id, picked))} className="size-5 accent-primary" />
                    </td>
                  )}
                  <td className={tdClass}>
                    <div className="flex flex-col gap-0.5">
                      <Link
                        href={locationHref(r.id)}
                        className={`font-semibold hover:underline ${inactive ? "text-muted-foreground" : "text-foreground"}`}
                      >
                        {r.name}
                      </Link>
                      <span className="text-xs text-muted-foreground">
                        {[r.addressSummary, r.phone].filter(Boolean).join(" · ")}
                      </span>
                      {r.stats?.suspensionOpen && (
                        <span className="mt-1">
                          <Pill tone="bad">{t("suspensionOpen")}</Pill>
                        </span>
                      )}
                    </div>
                  </td>
                  <td className={tdClass}>
                    <StatusBadge status={r.status} />
                  </td>
                  <td className={tdClass}>
                    {r.groups.length === 0 ? (
                      <span className="text-muted-foreground">{t("noGroup")}</span>
                    ) : (
                      <span className="flex flex-wrap gap-1">
                        {r.groups.map((g) => (
                          <span key={g.id} className="rounded-full bg-secondary px-2 py-0.5 text-xs text-secondary-foreground">
                            {g.name}
                          </span>
                        ))}
                      </span>
                    )}
                  </td>
                  <td className={`${tdClass} tabular-nums`}>
                    <div className="font-semibold text-foreground">{ratingText(r.stats?.reviews.avgRating ?? null)}</div>
                    <div className="text-xs text-muted-foreground">{(r.stats?.reviews.total ?? 0) === 0 ? t("noReviews") : t("reviewCount", { count: r.stats!.reviews.total })}</div>
                  </td>
                  <td className={`${tdClass} tabular-nums`}>
                    {r.stats && r.stats.openChanges > 0 ? (
                      <Link
                        href={`/locations/${r.id}/changes`}
                        className={linkClass}
                        aria-label={t("openAlertsAria", { count: r.stats.openChanges, name: r.name })}
                      >
                        {r.stats.openChanges}
                      </Link>
                    ) : (
                      <span className="text-muted-foreground">0</span>
                    )}
                  </td>
                  <td className={`${tdClass} text-right`}>
                    <div className="flex items-start justify-end gap-3">
                      {canManage && <LocationStatusToggle id={r.id} name={r.name} status={r.status} />}
                      <Link
                        href={locationHref(r.id)}
                        aria-label={t("openAria", { name: r.name })}
                        className={`${linkClass} py-2`}
                      >
                        {t("open")}
                      </Link>
                    </div>
                  </td>
                </tr>
                {r.needsRelink && (
                  <tr>
                    <td colSpan={canManage ? 7 : 6} className="bg-bad-bg px-3 py-2 text-sm text-bad">
                      {t.rich("relinkNote", {
                        link: (chunks) => (
                          <Link href={importHref} className="font-semibold underline underline-offset-2">
                            {chunks}
                          </Link>
                        ),
                      })}
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </TableWrap>
      {canManage && picked.size > 0 && (
        <div
          role="region"
          aria-label={t("bulkBarAria")}
          className="sticky bottom-3 z-10 flex flex-col gap-2 rounded-control border border-border bg-card p-3 shadow-card"
        >
          {confirming ? (
            <div
              role="group"
              aria-label={t("bulkRemoveAria", { count: removeIds.length })}
              className="flex flex-col gap-2 text-sm"
            >
              <p className="font-medium text-foreground">
                {t("bulkRemoveConfirm", { count: removeIds.length })}
              </p>
              <ul className="list-disc pl-5 text-muted-foreground">
                {removeNames.slice(0, 5).map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
                {removeNames.length > 5 && (
                  <li>{t("bulkMore", { count: removeNames.length - 5 })}</li>
                )}
              </ul>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={pending || removeIds.length === 0}
                  className={buttonClass}
                  onClick={() => run("remove")}
                >
                  {t("bulkRemoveYes", { count: removeIds.length })}
                </button>
                <button
                  type="button"
                  disabled={pending}
                  className={secondaryButtonClass}
                  onClick={() => setConfirming(false)}
                >
                  {t("removeNo")}
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <span className="mr-auto text-sm font-semibold text-foreground">
                {t("bulkSelected", { count: picked.size })}
              </span>
              {actions.map(({ action, ids }) =>
                action === "remove" ? (
                  <button
                    key={action}
                    type="button"
                    disabled={pending}
                    aria-label={t("bulkRemoveAria", { count: ids.length })}
                    className={secondaryButtonClass}
                    onClick={() => setConfirming(true)}
                  >
                    {t("bulkRemove")}
                  </button>
                ) : (
                  <button
                    key={action}
                    type="button"
                    disabled={pending}
                    aria-label={t("bulkActivateAria", { count: ids.length })}
                    className={secondaryButtonClass}
                    onClick={() => run(action)}
                  >
                    {t("bulkActivate")}
                  </button>
                ),
              )}
              <button
                type="button"
                disabled={pending}
                className={`${secondaryButtonClass} min-h-9 px-3`}
                onClick={() => select(new Set())}
              >
                {t("bulkClear")}
              </button>
            </div>
          )}
          {error && (
            <p role="alert" className="text-xs font-medium text-bad">
              {error}
            </p>
          )}
        </div>
      )}
      {error && picked.size === 0 && (
        <p role="alert" className="text-xs font-medium text-bad">
          {error}
        </p>
      )}
    </div>
  );
}
