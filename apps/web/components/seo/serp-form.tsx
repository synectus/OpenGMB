"use client";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { seo_serp_check } from "../../app/_generated/actions";
import { SEO_COUNTRIES, type PriceEstimate, type SeoCountry } from "../../lib/seo-keywords";
import { serpHref } from "../../lib/seo-lists";
import { inputClass, secondaryButtonClass } from "../ui";
import { PriceAction } from "./price-action";

const label = "flex flex-col gap-1 text-sm font-semibold text-foreground";

/**
 * The Google results form for staff. It is a plain GET form: "See price" reloads the page with the market in the address, and the
 * server reads the price for exactly that market. The paid button below it sends that price as its ceiling.
 */
export function SerpForm({
  workspaceId,
  keyword,
  countryIso,
  locationId,
  targetDomain,
  locationName,
  locations,
  price,
}: {
  workspaceId: string;
  keyword: string;
  countryIso: SeoCountry;
  locationId?: string;
  /** The title of the chosen location, when one is chosen (and has a map centre). */
  locationName: string | null;
  targetDomain: string;
  locations: { id: string; title: string }[];
  price: (PriceEstimate & { wouldExceed: boolean }) | null;
}) {
  const t = useTranslations("seoKeywords");
  const router = useRouter();
  return (
    <div className="flex flex-col gap-4 rounded-panel border border-border bg-card p-(--panel-p) shadow-card">
      <form action="/seo/serp" method="get" aria-label={t("serp.title")} className="flex flex-col gap-3">
        <input type="hidden" name="ws" value={workspaceId} />
        <div className="grid gap-3 sm:grid-cols-2">
          <label className={label}>
            {t("serp.keyword")}
            <input name="keyword" defaultValue={keyword} required minLength={2} maxLength={80} className={inputClass} />
          </label>
          <label className={label}>
            {t("serp.country")}
            <select name="country" defaultValue={countryIso} className={inputClass}>
              {SEO_COUNTRIES.map((c) => (
                <option key={c} value={c}>
                  {t(`countries.${c}`)}
                </option>
              ))}
            </select>
          </label>
          <label className={label}>
            {t("serp.location")}
            <select name="location" defaultValue={locationId ?? ""} className={inputClass}>
              <option value="">{t("serp.noLocation")}</option>
              {locations.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.title}
                </option>
              ))}
            </select>
          </label>
          <label className={label}>
            {t("serp.website")}
            <input name="domain" defaultValue={targetDomain} maxLength={200} className={inputClass} />
            <span className="text-xs font-normal text-muted-foreground">{t("serp.websiteHint")}</span>
          </label>
        </div>
        <button type="submit" className={`${secondaryButtonClass} self-start`}>
          {t("serp.seePrice")}
        </button>
      </form>
      {keyword.trim().length >= 2 && (
        <p data-testid="search-place" className="text-sm font-semibold text-foreground">
          {locationName ? t("serp.willSearchLocation", { name: locationName }) : t("serp.willSearchCountry", { country: t(`countries.${countryIso}`) })}
        </p>
      )}
      {keyword.trim().length >= 2 && (
        <PriceAction
          price={price}
          label={t("serp.check")}
          busyLabel={t("serp.checking")}
          run={async (maxChargeUsd) => {
            const r = await seo_serp_check({ workspaceId, keyword, countryIso, locationId, targetDomain: targetDomain || undefined, maxChargeUsd });
            if (r.ok) router.push(serpHref({ run: (r.data as { runId: string }).runId, ws: workspaceId }));
            return r as never;
          }}
        />
      )}
    </div>
  );
}
