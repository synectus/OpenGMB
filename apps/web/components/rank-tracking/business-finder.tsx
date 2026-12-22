"use client";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { geogrid_preview, geogrid_quickScans_create, seo_businesses_get, seo_businesses_search } from "../../app/_generated/actions";
import { canSearch, finderPriceLine, parseCoord, ratingText, scanButton, type FinderQuote } from "../../lib/business-finder";
import { SCAN_DEFAULTS } from "../../lib/quick-scan";
import { geogridHref } from "../../lib/rank-tracking";
import { buttonClass, ErrorText, inputClass, secondaryButtonClass } from "../ui";
import { NotLiveBadge } from "./badges";
import { CostBox, type Preview } from "./preview-and-run";

const label = "flex flex-col gap-1 text-sm font-semibold text-foreground";
type Business = { name: string; placeId: string; address: string | null; category: string | null; rating: number | null; reviewCount: number | null; lat: number; lng: number };

/**
 * "Find a business" on the Quick scan tab (SEO18): one paid Google Maps search around a typed point, then a one-click Quick scan of a
 * result. The scan is the existing geogrid.quickScans.create with that row's name, place id and position.
 */
export function BusinessFinder({ workspaces }: { workspaces: { id: string; name: string }[] }) {
  const t = useTranslations("geogrid");
  const tc = useTranslations("geogridCost");
  const router = useRouter();
  const [workspaceId, setWorkspaceId] = useState(workspaces[0]?.id ?? "");
  const [keyword, setKeyword] = useState("");
  const [lat, setLat] = useState("");
  const [lng, setLng] = useState("");
  const [fetched, setFetched] = useState<{ key: string; quote: FinderQuote | null } | null>(null);
  const [scanPrice, setScanPrice] = useState<Preview | null>(null);
  const [found, setFound] = useState<{ keyword: string; businesses: Business[]; byo: boolean } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [scanning, setScanning] = useState<string | null>(null);

  const word = keyword.trim();
  const latN = parseCoord(lat, 90);
  const lngN = parseCoord(lng, 180);
  const ready = word.length >= 2 && latN !== null && lngN !== null && workspaceId !== "";
  const quoteKey = ready ? `${workspaceId}|${word}|${latN}|${lngN}` : null;
  // A price read for other words or another point is never shown.
  const quote = fetched && fetched.key === quoteKey ? fetched.quote : null;

  // The price is read for exactly what is typed; the paid button sends that price as its ceiling.
  useEffect(() => {
    if (!quoteKey) return;
    let live = true;
    void seo_businesses_get({ workspaceId, quote: { keyword: word, centerLat: latN!, centerLng: lngN! } }).then((r) => {
      if (live && r.ok) setFetched({ key: quoteKey, quote: (r.data as { quote: FinderQuote | null }).quote });
    });
    return () => {
      live = false;
    };
  }, [quoteKey, workspaceId, word, latN, lngN, refresh]);

  // The price of the Quick scan a row starts, shown before the click.
  useEffect(() => {
    let live = true;
    void geogrid_preview({ driverId: "dataforseo_standard", gridSize: SCAN_DEFAULTS.gridSize, keywordCount: 1 }).then((r) => live && setScanPrice(r.ok ? (r.data as Preview) : null));
    return () => {
      live = false;
    };
  }, []);

  async function search(e: FormEvent) {
    e.preventDefault();
    if (!quote || latN === null || lngN === null) return;
    setPending(true);
    setError(null);
    const r = await seo_businesses_search({ workspaceId, keyword: word, centerLat: latN, centerLng: lngN, maxChargeUsd: quote.chargedUsd });
    setPending(false);
    if (!r.ok) return setError(`${r.error.code}: ${r.error.message}`);
    setFound({ keyword: word, businesses: (r.data as { businesses: Business[] }).businesses, byo: quote.byo });
    // The line now says the same search is free to reopen.
    setRefresh((n) => n + 1);
  }

  const scanBtn = scanButton(scanPrice, tc as never);

  async function scan(b: Business) {
    if (!scanBtn.enabled || !scanBtn.speed) return;
    setScanning(b.placeId);
    setError(null);
    const r = await geogrid_quickScans_create({
      workspaceId,
      businessName: b.name,
      placeId: b.placeId,
      keyword: found?.keyword ?? word,
      speed: scanBtn.speed,
      gridSize: SCAN_DEFAULTS.gridSize,
      radiusM: SCAN_DEFAULTS.radiusM,
      centerLat: b.lat,
      centerLng: b.lng,
    });
    setScanning(null);
    if (!r.ok) return setError(`${r.error.code}: ${r.error.message}`);
    const out = r.data as { scan: { id: string }; runs: { runId: string }[] };
    router.push(geogridHref({ view: "scan", config: out.scan.id, run: out.runs[0]?.runId }));
    router.refresh();
  }

  return (
    <section id="find-business" aria-label={t("finder.label")} className="flex flex-col gap-4 rounded-panel border border-border bg-card p-(--panel-p) shadow-card">
      <h2 className="font-display text-base font-bold text-foreground">{t("finder.heading")}</h2>
      <p className="text-sm text-muted-foreground">{t("finder.hint")}</p>
      <form aria-label={t("finder.label")} onSubmit={search} className="flex flex-col gap-3">
        <div className="grid gap-3 sm:grid-cols-3">
          <label className={label}>
            {t("finder.what")}
            <input value={keyword} onChange={(e) => setKeyword(e.target.value)} required minLength={2} maxLength={80} placeholder={t("finder.whatPlaceholder")} className={inputClass} />
          </label>
          <label className={label}>
            {t("finder.lat")}
            <input value={lat} onChange={(e) => setLat(e.target.value)} required inputMode="decimal" className={inputClass} />
          </label>
          <label className={label}>
            {t("finder.lng")}
            <input value={lng} onChange={(e) => setLng(e.target.value)} required inputMode="decimal" className={inputClass} />
          </label>
        </div>
        {workspaces.length > 1 && (
          <label className={label}>
            {t("scanForm.saveTo")}
            <select value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)} className={inputClass}>
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" className={buttonClass} disabled={pending || !canSearch(quote)}>
            {pending ? t("finder.searching") : t("finder.search")}
          </button>
          {quote && (
            <p role="status" data-testid="finder-price" className="flex flex-wrap items-center gap-2 text-sm font-semibold text-foreground">
              {quote.source !== "live" && !quote.cached && !quote.byo && <NotLiveBadge />}
              {finderPriceLine(quote, tc as never)}
            </p>
          )}
        </div>
        <ErrorText message={error} />
      </form>
      {found && (
        <div role="region" aria-label={t("finder.results")} className="flex flex-col gap-3">
          <h3 className="font-display text-sm font-bold text-foreground">{t("finder.results")}</h3>
          {found.businesses.length === 0 ? (
            <p className="text-sm text-muted-foreground">{found.byo ? t("finder.noneByo") : t("finder.none")}</p>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[40rem] text-left text-sm">
                  <thead>
                    <tr className="border-b border-border text-muted-foreground">
                      <th scope="col" className="py-2 pr-3 font-semibold">{t("finder.colName")}</th>
                      <th scope="col" className="py-2 pr-3 font-semibold">{t("finder.colAddress")}</th>
                      <th scope="col" className="py-2 pr-3 font-semibold">{t("finder.colRating")}</th>
                      <th scope="col" className="py-2 pr-3 font-semibold">{t("finder.colPlaceId")}</th>
                      <th scope="col" className="py-2 font-semibold"><span className="sr-only">{t("finder.scan")}</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {found.businesses.map((b) => (
                      <tr key={b.placeId} className="border-b border-border align-top">
                        <th scope="row" className="py-2 pr-3 font-semibold text-foreground">{b.name}</th>
                        <td className="py-2 pr-3 text-muted-foreground">{b.address ?? "-"}</td>
                        <td className="py-2 pr-3">{ratingText(b.rating, b.reviewCount)}</td>
                        <td className="py-2 pr-3 font-mono text-xs break-all">{b.placeId}</td>
                        <td className="py-2">
                          <button type="button" className={secondaryButtonClass} disabled={scanning !== null || !scanBtn.enabled} aria-label={t("finder.scanFor", { name: b.name })} onClick={() => scan(b)}>
                            {scanning === b.placeId ? t("finder.scanning") : scanBtn.label}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="text-xs text-muted-foreground">{t("finder.scanNote", { size: SCAN_DEFAULTS.gridSize, radius: SCAN_DEFAULTS.radiusM })}</p>
              {scanPrice && <CostBox p={scanPrice} />}
            </>
          )}
        </div>
      )}
    </section>
  );
}
