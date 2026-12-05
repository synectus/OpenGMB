"use client";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { seo_sites_save } from "../../app/_generated/actions";
import { SEO_COUNTRIES, type SeoCountry } from "../../lib/seo-keywords";
import { sitesHref } from "../../lib/seo-sites";
import { buttonClass, ErrorText, inputClass } from "../ui";

const label = "flex flex-col gap-1 text-sm font-semibold text-foreground";

/** Add a site: the website, its country and optionally one of the workspace's locations. Free; the check is a separate, priced click. */
export function SiteForm({
  workspaceId,
  domain,
  countryIso,
  locationId,
  prefilled,
  locations,
}: {
  workspaceId: string;
  domain: string;
  countryIso: SeoCountry;
  locationId?: string;
  prefilled: boolean;
  locations: { id: string; title: string }[];
}) {
  const t = useTranslations("seoKeywords");
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    const r = await seo_sites_save({
      workspaceId,
      domain: String(f.get("domain") ?? ""),
      countryIso: String(f.get("country") ?? "US"),
      ...(f.get("location") ? { locationId: String(f.get("location")) } : {}),
    });
    setBusy(false);
    if (!r.ok) return setError(r.error.message);
    router.push(sitesHref({ ws: workspaceId, site: (r.data as { siteId: string }).siteId }));
    router.refresh();
  }

  return (
    <form onSubmit={submit} aria-label={t("sites.addTitle")} className="flex flex-col gap-3 rounded-panel border border-border bg-card p-(--panel-p) shadow-card">
      <h2 className="font-display text-lg font-bold text-foreground">{t("sites.addTitle")}</h2>
      {prefilled && <p className="text-sm text-muted-foreground">{t("sites.prefilled")}</p>}
      <div className="grid gap-3 sm:grid-cols-3">
        <label className={label}>
          {t("sites.website")}
          <input name="domain" defaultValue={domain} required minLength={3} maxLength={300} className={inputClass} />
          <span className="text-xs font-normal text-muted-foreground">{t("sites.websiteHint")}</span>
        </label>
        <label className={label}>
          {t("sites.country")}
          <select name="country" defaultValue={countryIso} className={inputClass}>
            {SEO_COUNTRIES.map((c) => (
              <option key={c} value={c}>
                {t(`countries.${c}`)}
              </option>
            ))}
          </select>
        </label>
        <label className={label}>
          {t("sites.location")}
          <select name="location" defaultValue={locationId ?? ""} className={inputClass}>
            <option value="">{t("sites.noLocation")}</option>
            {locations.map((l) => (
              <option key={l.id} value={l.id}>
                {l.title}
              </option>
            ))}
          </select>
        </label>
      </div>
      <button type="submit" className={`${buttonClass} self-start`} disabled={busy}>
        {busy ? t("sites.adding") : t("sites.add")}
      </button>
      <ErrorText message={error} />
    </form>
  );
}
