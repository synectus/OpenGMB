"use client";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { seo_cities_search, seo_rank_save } from "../../app/_generated/actions";
import { checksLabel, projectPrice, splitKeywords, type Pricing } from "../../lib/seo-rank";
import { shortCity } from "../../lib/seo-keywords";
import { usd } from "../../lib/rank-tracking";
import { buttonClass, ErrorText, inputClass, secondaryButtonClass } from "../ui";

type CityOption = { locationName: string; locationType: string };
const label = "flex flex-col gap-1 text-sm font-semibold text-foreground";

/** The price sentence for a keyword count and cadence. Needs the staff-only seoKeywordsCost messages (rendered for cost roles only). */
export function RankPriceLine({ pricing, keywords, schedule, sample }: { pricing: Pricing; keywords: number; schedule: "daily" | "weekly"; sample: boolean }) {
  const tc = useTranslations("seoKeywordsCost");
  const p = projectPrice(pricing, keywords, schedule);
  const count = checksLabel(pricing.checksPerMonth[schedule]);
  const text = pricing.byo
    ? tc("rank.byo")
    : sample
      ? tc("rank.sample", { check: usd(p.listPerCheckUsd), month: usd(p.listMonthlyUsd) })
      : tc("rank.line", { check: usd(p.perCheckUsd), month: usd(p.monthlyUsd), count });
  return (
    <p role="status" data-testid="rank-price-line" className="text-sm font-semibold text-foreground">
      {text}
    </p>
  );
}

/**
 * Create the tracker (keywords, city, cadence) or, with `edit`, change its keywords and cadence. The price of one check and of a month
 * is shown before Save, and Save sends that month's figure as the most it may cost.
 */
export function RankSetupForm({
  siteId,
  countryIso,
  countryName,
  pricing,
  sample,
  maxKeywords,
  lists,
  edit,
  onDone,
}: {
  siteId: string;
  countryIso: string;
  countryName: string;
  pricing: Pricing | null;
  sample: boolean;
  maxKeywords: number;
  lists: { id: string; name: string; keywordCount: number }[];
  edit?: { keywords: string[]; schedule: "daily" | "weekly" };
  onDone?: () => void;
}) {
  const t = useTranslations("seoKeywords");
  const router = useRouter();
  const [text, setText] = useState((edit?.keywords ?? []).join("\n"));
  const [listId, setListId] = useState("");
  const [cityText, setCityText] = useState("");
  const [city, setCity] = useState<string | null>(null);
  const [found, setFound] = useState<{ key: string; list: CityOption[] } | null>(null);
  const [schedule, setSchedule] = useState<"daily" | "weekly">(edit?.schedule ?? "daily");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [skippedNote, setSkippedNote] = useState<string | null>(null);
  const typed = splitKeywords(text);
  // The count the price line shows and the maximum is set at: typed keywords plus the imported list (an upper bound; the server de-duplicates).
  const listSize = lists.find((l) => l.id === listId)?.keywordCount ?? 0;
  const shownCount = Math.min(maxKeywords, Math.max(typed.length + listSize, 1));
  const cityKey = `${countryIso}|${cityText.trim()}`;
  const options = city === null && found?.key === cityKey ? found.list : null;

  // City suggestions: 300 ms after the last keystroke, only for text the user has not yet picked.
  useEffect(() => {
    if (edit || city !== null || cityKey.length < 3 || cityText.trim().length < 2) return;
    let live = true;
    const id = setTimeout(() => {
      void seo_cities_search({ countryIso, query: cityText.trim() }).then((r) => {
        if (live) setFound({ key: cityKey, list: r.ok ? (r.data as { cities: CityOption[] }).cities.filter((c) => c.locationType === "City") : [] });
      });
    }, 300);
    return () => {
      live = false;
      clearTimeout(id);
    };
  }, [cityText, cityKey, city, countryIso, edit]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (typed.length === 0 && !listId) return setError(t("sites.rank.setup.needKeywords"));
    if (cityText.trim() && city === null && !edit) return setError(t("sites.rank.setup.cityHint"));
    setBusy(true);
    setError(null);
    const maxChargeUsd = pricing ? projectPrice(pricing, shownCount, schedule).monthlyUsd : undefined;
    const r = await seo_rank_save({
      siteId,
      ...(edit ? { keywords: typed } : { ...(typed.length ? { keywords: typed } : {}), city }),
      ...(listId ? { fromListId: listId } : {}),
      schedule,
      // The most it may cost a month: the month at the keyword count shown (a list import counts at the cap, so a long list never fails the check).
      ...(maxChargeUsd !== undefined ? { maxChargeUsd } : {}),
    });
    setBusy(false);
    if (!r.ok) return setError(r.error.message);
    const skippedCount = (r.data as { skippedCount?: number }).skippedCount ?? 0;
    // Keywords of an imported list that were left out are told before the page moves on.
    if (skippedCount > 0) return setSkippedNote(t("sites.rank.setup.listSkipped", { count: skippedCount }));
    router.refresh();
    onDone?.();
  }

  return (
    <form onSubmit={submit} aria-label={t("sites.rank.setup.title")} className="flex flex-col gap-3 text-left">
      <label className={label}>
        {t("sites.rank.setup.keywords")}
        <textarea name="keywords" rows={6} value={text} onChange={(e) => setText(e.target.value)} className={inputClass} />
        <span className="text-xs font-normal text-muted-foreground">{t("sites.rank.setup.keywordsHint", { max: maxKeywords, chars: 80 })}</span>
      </label>
      {lists.length > 0 && (
        <label className={label}>
          {t("sites.rank.setup.importList")}
          <select value={listId} onChange={(e) => setListId(e.target.value)} className={inputClass}>
            <option value="">{t("sites.rank.setup.importNone")}</option>
            {lists.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name} ({l.keywordCount})
              </option>
            ))}
          </select>
        </label>
      )}
      {!edit && (
        <div className="relative flex flex-col gap-1">
          <label htmlFor="rank-city" className="text-sm font-semibold text-foreground">
            {t("sites.rank.setup.city")}
          </label>
          <div className="flex gap-2">
            <input
              id="rank-city"
              role="combobox"
              aria-expanded={options !== null}
              aria-controls="rank-city-list"
              aria-autocomplete="list"
              autoComplete="off"
              placeholder={t("sites.rank.setup.cityPlaceholder")}
              value={cityText}
              onChange={(e) => {
                setCityText(e.target.value);
                setCity(null);
              }}
              className={`${inputClass} min-w-0 flex-1`}
            />
          </div>
          <span className="text-xs text-muted-foreground">{city ? city : t("sites.rank.setup.wholeCountry", { country: countryName })}. {t("sites.rank.setup.cityHint")}</span>
          {options !== null && (
            <ul id="rank-city-list" role="listbox" aria-label={t("sites.rank.setup.city")} className="absolute top-full z-10 mt-1 max-h-60 w-full overflow-auto rounded-control border border-border bg-card shadow-card">
              {options.length === 0 ? (
                <li className="px-3 py-2 text-sm text-muted-foreground">{t("sites.rank.setup.noCities")}</li>
              ) : (
                options.map((o) => (
                  <li key={o.locationName} role="option" aria-selected={city === o.locationName}>
                    <button
                      type="button"
                      className="w-full px-3 py-2 text-left text-sm hover:bg-muted"
                      onClick={() => {
                        setCity(o.locationName);
                        setCityText(shortCity(o.locationName));
                      }}
                    >
                      {o.locationName}
                    </button>
                  </li>
                ))
              )}
            </ul>
          )}
        </div>
      )}
      <fieldset className="flex flex-wrap items-center gap-4 text-sm">
        <legend className="mb-1 font-semibold text-foreground">{t("sites.rank.setup.schedule")}</legend>
        {(["daily", "weekly"] as const).map((s) => (
          <label key={s} className="inline-flex items-center gap-2">
            <input type="radio" name="schedule" value={s} checked={schedule === s} onChange={() => setSchedule(s)} />
            {t(`sites.rank.setup.${s}`)}
          </label>
        ))}
      </fieldset>
      {pricing && <RankPriceLine pricing={pricing} keywords={shownCount} schedule={schedule} sample={sample} />}
      <ErrorText message={error} />
      {skippedNote && (
        <div role="status" className="flex flex-wrap items-center gap-3 text-sm text-foreground">
          <span>{skippedNote}</span>
          <button
            type="button"
            className={buttonClass}
            onClick={() => {
              router.refresh();
              onDone?.();
            }}
          >
            {t("sites.rank.setup.continue")}
          </button>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={buttonClass} disabled={busy}>
          {busy ? t("sites.rank.setup.saving") : edit ? t("sites.rank.actions.saveChanges") : t("sites.rank.setup.save")}
        </button>
        {onDone && (
          <button type="button" className={secondaryButtonClass} onClick={onDone}>
            {t("sites.rank.actions.cancel")}
          </button>
        )}
      </div>
    </form>
  );
}
