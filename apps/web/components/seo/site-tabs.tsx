import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { SITE_TABS, type SiteTab } from "../../lib/seo-competitors";
import { sitesHref } from "../../lib/seo-sites";

/** The sections of one saved site. Links, so the page stays server rendered and a reload keeps the tab. */
export async function SiteTabs({ workspaceId, siteId, active }: { workspaceId: string; siteId: string; active: SiteTab }) {
  const t = await getTranslations("seoKeywords");
  return (
    <nav aria-label={t("sites.tabs.label")} className="flex flex-wrap gap-2">
      {SITE_TABS.map((tab) => (
        <Link
          key={tab}
          href={sitesHref({ ws: workspaceId, site: siteId, tab: tab === "overview" ? undefined : tab })}
          aria-current={tab === active ? "page" : undefined}
          className={tab === active ? "rounded-control bg-muted px-3 py-1 text-sm font-semibold text-foreground" : "rounded-control px-3 py-1 text-sm text-brand-text underline underline-offset-2"}
        >
          {t(`sites.tabs.${tab}`)}
        </Link>
      ))}
    </nav>
  );
}
