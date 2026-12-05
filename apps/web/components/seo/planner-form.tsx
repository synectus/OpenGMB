"use client";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { seo_cities_search, seo_planner_get, seo_planner_run } from "../../app/_generated/actions";
import { sameSelection } from "../../lib/seo-planner";
import type { PriceEstimate } from "../../lib/seo-keywords";
import { buttonClass, ErrorText, inputClass, secondaryButtonClass } from "../ui";
import { usePollWhile } from "./poll";
import { PriceAction } from "./price-action";

type Quote = (PriceEstimate & { wouldExceed: boolean }) | null;
type Counts = { cells: number; notChecked: number };
type CityOption = { locationName: string; locationType: string };
type Got = { selection: { cells: { sent: boolean }[] } | null; quote: Quote };

const label = "flex flex-col gap-1 text-sm font-semibold text-foreground";
const plain = (geotarget: string) => geotarget.split(",")[0] ?? geotarget;
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The planner's selection for staff (geogrid:manage): the services as a checklist, the cities as chips, the phrase count and
 * the price of exactly this selection. The price is asked again after every change and the button waits for it, so the
 * price clicked is always the price shown.
 */
export function PlannerForm({
  locationId,
  countryIso,
  selected,
  seedServices,
  cities: initialCities,
  unmatched,
  initialQuote,
  initialCounts,
  working,
  sample,
}: {
  locationId: string;
  countryIso: string;
  selected: string[];
  seedServices: string[];
  cities: string[];
  unmatched: { placeName: string; candidates: string[] }[];
  initialQuote: Quote;
  initialCounts: Counts | null;
  /** A run is queued or running. */
  working: boolean;
  sample: boolean;
}) {
  const t = useTranslations("seoKeywords");
  const tc = useTranslations("seoKeywordsCost");
  const gaveUp = usePollWhile(working);
  const [options, setOptions] = useState<string[]>(() => [...new Set([...selected, ...seedServices])]);
  const [checked, setChecked] = useState<string[]>(selected);
  const [cities, setCities] = useState<string[]>(initialCities);
  const [open, setOpen] = useState(unmatched);
  const [serviceText, setServiceText] = useState("");
  const [cityText, setCityText] = useState("");
  const [found, setFound] = useState<{ key: string; list: CityOption[] }>({ key: "", list: [] });
  const [priced, setPriced] = useState<{ services: string[]; cities: string[]; quote: Quote; counts: Counts | null }>({ services: selected, cities: initialCities, quote: initialQuote, counts: initialCounts });
  const [priceError, setPriceError] = useState<{ key: string; message: string } | null>(null);
  const first = useRef(true);

  const current = { services: checked, cities };
  const selKey = JSON.stringify([checked, cities]);
  const cityKey = `${countryIso}|${cityText.trim()}`;
  const ready = checked.length > 0 && cities.length > 0;
  const upToDate = sameSelection(current, priced);

  // The price of the current selection, asked again after every change (300 ms after the last one).
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (!ready) return;
    let live = true;
    const id = setTimeout(() => {
      void seo_planner_get({ locationId, countryIso: countryIso as never, services: checked, cities }).then((r) => {
        if (!live) return;
        if (!r.ok) return setPriceError({ key: selKey, message: r.error.message });
        const g = r.data as unknown as Got;
        const cells = g.selection?.cells ?? [];
        setPriced({ services: checked, cities, quote: g.quote, counts: { cells: cells.length, notChecked: cells.filter((c) => !c.sent).length } });
      });
    }, 300);
    return () => {
      live = false;
      clearTimeout(id);
    };
  }, [checked, cities, ready, locationId, countryIso, selKey]);

  // The city search (the same list keyword research uses).
  useEffect(() => {
    const q = cityText.trim();
    if (q.length < 2) return;
    let live = true;
    const id = setTimeout(() => {
      void seo_cities_search({ countryIso: countryIso as never, query: q }).then((r) => {
        if (live) setFound({ key: cityKey, list: r.ok ? (r.data as { cities: CityOption[] }).cities : [] });
      });
    }, 300);
    return () => {
      live = false;
      clearTimeout(id);
    };
  }, [cityText, countryIso, cityKey]);

  function addService() {
    const name = serviceText.trim().replace(/\s+/g, " ");
    if (!name) return;
    const existing = options.find((o) => same(o, name));
    if (!existing) setOptions((o) => [...o, name]);
    const use = existing ?? name;
    setChecked((c) => (c.some((x) => same(x, use)) ? c : [...c, use]));
    setServiceText("");
  }
  // Two cities with one plain name (Springfield in two states) are one keyword, so the second is not offered.
  const taken = (name: string) => cities.some((x) => same(plain(x), plain(name)));
  const addCity = (name: string) => {
    setCities((c) => (c.some((x) => same(plain(x), plain(name))) ? c : [...c, name]));
    setCityText("");
  };

  const shownCities = cityText.trim().length >= 2 && found.key === cityKey ? found.list.filter((o) => !taken(o.locationName)) : [];
  const shownError = priceError && priceError.key === selKey ? priceError.message : null;
  const counts = upToDate ? priced.counts : null;
  const price = upToDate ? priced.quote : null;

  return (
    <div className="flex flex-col gap-4 rounded-panel border border-border bg-card p-(--panel-p) shadow-card">
      <fieldset className="flex flex-col gap-2">
        <legend className="font-display text-base font-bold text-foreground">{t("planner.servicesHeading")}</legend>
        {options.length > 0 && (
          <ul className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
            {options.map((o) => (
              <li key={o}>
                <label className="flex items-center gap-2 text-sm text-foreground">
                  <input type="checkbox" checked={checked.some((c) => same(c, o))} onChange={(e) => setChecked((c) => (e.target.checked ? [...c, o] : c.filter((x) => !same(x, o))))} />
                  <span className="break-words">{o}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap items-end gap-2">
          <label className={label}>
            {t("planner.addServiceLabel")}
            <input value={serviceText} onChange={(e) => setServiceText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), addService())} maxLength={80} className={inputClass} />
          </label>
          <button type="button" className={secondaryButtonClass} onClick={addService}>
            {t("planner.addService")}
          </button>
        </div>
      </fieldset>

      <fieldset className="flex flex-col gap-2">
        <legend className="font-display text-base font-bold text-foreground">{t("planner.citiesHeading")}</legend>
        {cities.length > 0 && (
          <ul className="flex flex-wrap gap-2">
            {cities.map((c) => (
              <li key={c} className="flex items-center gap-1 rounded-control bg-muted px-2 py-1 text-sm text-foreground">
                <span title={c}>{plain(c)}</span>
                <button type="button" aria-label={t("planner.removeCity", { city: plain(c) })} className="min-h-6 min-w-6 px-1 font-semibold text-brand-text" onClick={() => setCities((x) => x.filter((y) => y !== c))}>
                  {"×"}
                </button>
              </li>
            ))}
          </ul>
        )}
        {open.map((u) => (
          <div key={u.placeName} className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <span>{t("planner.notMatched", { name: u.placeName })}</span>
            {u.candidates.map((c) => (
              <button
                key={c}
                type="button"
                className={secondaryButtonClass}
                onClick={() => {
                  addCity(c);
                  setOpen((o) => o.filter((x) => x.placeName !== u.placeName));
                }}
              >
                {t("planner.useCity", { city: c.split(",").slice(0, 2).join(", ") })}
              </button>
            ))}
            <button type="button" className={secondaryButtonClass} onClick={() => setCityText(plain(u.placeName))}>
              {t("planner.addCityLabel")}
            </button>
          </div>
        ))}
        <label className={label}>
          {t("planner.addCityLabel")}
          <input value={cityText} onChange={(e) => setCityText(e.target.value)} maxLength={80} className={inputClass} />
          <span className="text-xs font-normal text-muted-foreground">{t("planner.cityHint")}</span>
        </label>
        {shownCities.length > 0 && (
          <ul aria-label={t("planner.citiesHeading")} className="flex flex-col divide-y divide-border rounded-control border border-border">
            {shownCities.map((o) => (
              <li key={o.locationName}>
                <button type="button" className="w-full px-3 py-2 text-left text-sm text-foreground hover:bg-muted" onClick={() => addCity(o.locationName)}>
                  {o.locationName}
                </button>
              </li>
            ))}
          </ul>
        )}
      </fieldset>

      {counts && (
        <p data-testid="planner-count" className="text-sm text-muted-foreground">
          {t("planner.count", { cells: counts.cells, notChecked: counts.notChecked })}
        </p>
      )}
      {!ready && <p className="text-sm text-muted-foreground">{t("planner.pickMore")}</p>}

      <div className="flex flex-col gap-3">
        {working ? (
          <div role="status" className="text-sm text-muted-foreground">
            {gaveUp ? t("planner.stillWorking") : t("planner.state.running")}
          </div>
        ) : price ? (
          <PriceAction
            price={price}
            label={t("planner.getVolumes")}
            busyLabel={t("planner.gettingVolumes")}
            cachedKey="planner.cached"
            run={(maxChargeUsd) => seo_planner_run({ locationId, countryIso: countryIso as never, services: checked, cities, maxChargeUsd }) as never}
          />
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className={buttonClass} disabled>
              {t("planner.getVolumes")}
            </button>
            {ready && !shownError && (
              <span role="status" className="text-sm text-muted-foreground">
                {tc("price.checking")}
              </span>
            )}
          </div>
        )}
        {sample && <p className="text-xs text-muted-foreground">{t("planner.sample")}</p>}
        <ErrorText message={shownError} />
      </div>
    </div>
  );
}
