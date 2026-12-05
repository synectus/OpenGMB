"use client";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { seo_competitors_run, seo_competitors_update } from "../../app/_generated/actions";
import type { PriceEstimate } from "../../lib/seo-keywords";
import { httpLink, sitesHref } from "../../lib/seo-sites";
import { buttonClass, destructiveButtonClass, EmptyState, ErrorText, inputClass, linkClass, secondaryButtonClass } from "../ui";
import { usePollWhile } from "./poll";
import { PriceAction } from "./price-action";

export type CompetitorEntry = { domain: string; source: "suggested" | "typed" };
export type SuggestionView = { domain: string; sharedKeywords: number; avgPosition: number | null; etv: number | null; added: boolean };

const num = (n: number | null, none: string) => (n === null ? none : Math.round(n).toLocaleString("en-US"));

function Domain({ domain }: { domain: string }) {
  // The domain was normalised on the server, but a link is only made when it parses as http(s).
  const u = httpLink(`https://${domain}`);
  return u ? (
    <a href={u.href} className={linkClass} rel="noreferrer noopener" target="_blank">
      {domain}
    </a>
  ) : (
    <>{domain}</>
  );
}

/** The competitor websites of one site: the list, adding and removing (managers), and the priced suggestions. */
export function SiteCompetitors({
  siteId,
  workspaceId,
  countryName,
  max,
  list,
  suggestions,
  suggestWorking,
  suggestFailed,
  suggestPrice,
  sample,
  canManage,
}: {
  siteId: string;
  workspaceId: string;
  countryName: string;
  max: number;
  list: CompetitorEntry[];
  /** The latest suggestions, or null when never asked for. */
  suggestions: SuggestionView[] | null;
  suggestWorking: boolean;
  suggestFailed: boolean;
  suggestPrice: (PriceEstimate & { wouldExceed: boolean }) | null;
  sample: boolean;
  canManage: boolean;
}) {
  const t = useTranslations("seoKeywords");
  const router = useRouter();
  const gaveUp = usePollWhile(suggestWorking);
  const [domain, setDomain] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const none = t("labels.noData");
  const full = list.length >= max;

  async function change(input: { add?: string[]; remove?: string[] }) {
    setBusy(true);
    setError(null);
    const r = await seo_competitors_update({ siteId, ...input });
    setBusy(false);
    if (!r.ok) return setError(r.error.message);
    setDomain("");
    router.refresh();
  }

  return (
    <section aria-label={t("sites.competitors.listHeading")} className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">
        {t("sites.competitors.intro")}{" "}
        <Link href="/geogrid" className={linkClass}>
          {t("sites.competitors.rankTracking")}
        </Link>
      </p>

      <div className="flex flex-col gap-3 rounded-panel border border-border bg-card p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="font-display text-base font-bold text-foreground">{t("sites.competitors.listHeading")}</h3>
          <span data-testid="competitor-count" className="text-sm text-muted-foreground">
            {t("sites.competitors.count", { count: list.length, max })}
          </span>
        </div>
        {list.length === 0 ? (
          <EmptyState title={t("sites.competitors.none")}>
            {t("sites.competitors.noneHint")}{" "}
            {canManage ? (
              <a
                href="#competitor-add"
                className={linkClass}
                // A same-page link only scrolls; move focus into the field so a keyboard user can type at once.
                onClick={(e) => {
                  e.preventDefault();
                  document.getElementById("competitor-add")?.focus();
                }}
              >
                {t("sites.competitors.addLabel")}
              </a>
            ) : (
              <Link href={sitesHref({ ws: workspaceId, site: siteId })} className={linkClass}>
                {t("sites.competitors.backOverview")}
              </Link>
            )}
          </EmptyState>
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {list.map((c) => (
              <li key={c.domain} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <span className="flex flex-col">
                  <strong className="break-all text-foreground">
                    <Domain domain={c.domain} />
                  </strong>
                  <span className="text-xs text-muted-foreground">{t(`sites.competitors.${c.source}`)}</span>
                </span>
                {canManage && (
                  <button
                    type="button"
                    className={destructiveButtonClass}
                    disabled={busy}
                    aria-label={t("sites.competitors.removeLabel", { domain: c.domain })}
                    onClick={() => {
                      if (window.confirm(t("sites.competitors.confirmRemove"))) void change({ remove: [c.domain] });
                    }}
                  >
                    {t("sites.competitors.remove")}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        {canManage && (
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (domain.trim()) void change({ add: [domain.trim()] });
            }}
          >
            <label className="flex flex-col gap-1 text-sm font-semibold text-foreground">
              {t("sites.competitors.addLabel")}
              <input id="competitor-add" value={domain} onChange={(e) => setDomain(e.target.value)} maxLength={300} disabled={full} className={inputClass} />
              <span className="text-xs font-normal text-muted-foreground">{t("sites.competitors.addHint")}</span>
            </label>
            <button type="submit" className={buttonClass} disabled={busy || full || !domain.trim()}>
              {busy ? t("sites.competitors.adding") : t("sites.competitors.addBtn")}
            </button>
          </form>
        )}
        {canManage && full && <p className="text-xs text-muted-foreground">{t("sites.competitors.full")}</p>}
        {!canManage && <p className="text-xs text-muted-foreground">{t("sites.competitors.viewOnly")}</p>}
        <ErrorText message={error} />
      </div>

      {(canManage || suggestions) && (
        <div className="flex flex-col gap-3 rounded-panel border border-border bg-card p-4">
          <h3 className="font-display text-base font-bold text-foreground">{t("sites.competitors.suggestHeading")}</h3>
          {canManage &&
            (suggestWorking ? (
              <div role="status" className="text-sm text-muted-foreground">
                {gaveUp ? t("sites.stillWorking") : t("sites.competitors.suggesting")}
              </div>
            ) : (
              <PriceAction
                price={suggestPrice}
                label={suggestions ? t("sites.competitors.suggestAgain") : t("sites.competitors.suggestBtn")}
                busyLabel={t("sites.competitors.suggesting")}
                cachedKey="sites.cached"
                run={(maxChargeUsd) => seo_competitors_run({ siteId, kind: "suggest", maxChargeUsd }) as never}
              />
            ))}
          {sample && canManage && <p className="text-xs text-muted-foreground">{t("sites.sample")}</p>}
          {suggestFailed && !suggestWorking && (
            <p role="status" className="text-sm text-foreground">
              {t("sites.competitors.suggestFailed")}
            </p>
          )}
          {suggestions && suggestions.length === 0 && <p className="text-sm text-muted-foreground">{t("sites.competitors.suggestEmpty", { country: countryName })}</p>}
          {suggestions && suggestions.length > 0 && (
            <>
              <p className="text-xs text-muted-foreground">{t("sites.competitors.suggestNote", { country: countryName })}</p>
              <ul data-testid="suggestions" className="flex flex-col gap-2">
                {suggestions.map((s) => (
                  <li key={s.domain} className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border p-3 text-sm">
                    <span className="flex flex-col gap-0.5">
                      <strong className="break-all text-foreground">
                        <Domain domain={s.domain} />
                      </strong>
                      <span className="text-muted-foreground">{t("sites.competitors.shared")}: {s.sharedKeywords.toLocaleString("en-US")}</span>
                      <span className="text-muted-foreground">{t("sites.competitors.avgPosition")}: {s.avgPosition === null ? none : s.avgPosition.toFixed(1)}</span>
                      <span className="text-muted-foreground">{t("sites.competitors.estVisits")}: {num(s.etv, none)}</span>
                    </span>
                    {canManage && (
                      <button type="button" className={secondaryButtonClass} disabled={busy || s.added || full} onClick={() => void change({ add: [s.domain] })}>
                        {s.added ? t("sites.competitors.added") : t("sites.competitors.add")}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </section>
  );
}
