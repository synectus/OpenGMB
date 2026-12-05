"use client";
import { useTranslations } from "next-intl";
import { httpLink } from "../../lib/seo-sites";
import { rankChange, rankPage, sparkValues, type RankData } from "../../lib/seo-rank";
import { linkClass } from "../ui";
import { Sparkline } from "../locations/sparkline";

/** One card per keyword (never a wide table, so 100 keywords stay readable at 390 px): position, change, ranking page and a trend line. */
export function RankKeywordCards({ keywords }: { keywords: RankData["keywords"] }) {
  const t = useTranslations("seoKeywords");
  return (
    <ul aria-label={t("sites.rank.keywords.title")} className="grid gap-3 sm:grid-cols-2">
      {keywords.map((k) => {
        const change = rankChange({ latest: k.latest ? k.latest.position : undefined, previous: k.previous ? k.previous.position : undefined });
        const page = rankPage(k.latest);
        const link = page.kind === "link" ? httpLink(page.url) : null;
        const shown = link ? `${link.pathname}${link.search}` || "/" : null;
        const improved = change.dir === "up" || change.dir === "new";
        return (
          <li key={k.keyword} data-testid="rank-keyword" className="flex flex-col gap-1 rounded-control border border-border bg-card p-3 text-sm">
            <span className="break-words font-semibold text-foreground">{k.keyword}</span>
            <span data-testid="rank-position" className="font-display text-lg font-extrabold tabular-nums text-foreground">
              {!k.latest ? t("sites.rank.keywords.noReading") : k.latest.position === null ? t("sites.rank.keywords.notRanked") : t("sites.rank.keywords.position", { n: k.latest.position })}
            </span>
            {change.dir !== "none" && (
              <span className={`text-xs font-semibold ${change.dir === "same" ? "text-muted-foreground" : improved ? "text-good" : "text-bad"}`}>
                {change.dir === "up" || change.dir === "down" ? t(`sites.rank.keywords.change.${change.dir}`, { n: change.by }) : t(`sites.rank.keywords.change.${change.dir}`)}
              </span>
            )}
            {page.kind === "unknown" && <span data-testid="rank-page-unknown" className="text-xs text-muted-foreground">{t("sites.rank.keywords.pageUnknown")}</span>}
            {shown && (
              <span className="truncate text-xs text-muted-foreground" title={link?.href ?? shown}>
                {link ? (
                  <a href={link.href} className={linkClass} rel="noreferrer noopener" target="_blank">
                    {shown}
                  </a>
                ) : (
                  shown
                )}
              </span>
            )}
            {k.history.length > 1 && (
              <div role="img" aria-label={t("sites.rank.keywords.history", { keyword: k.keyword })}>
                <Sparkline values={sparkValues(k.history)} up={improved || change.dir === "same"} />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
