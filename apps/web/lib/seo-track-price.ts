import { getTranslations } from "next-intl/server";
import type { geogridSettingsGet } from "@opengmb/core";
import { trackCheckPriceUsd } from "./track-price";
import { geogrid_settings_get } from "../app/_generated/actions";

type Handler<T extends { handler: (...a: never[]) => unknown }> = Awaited<ReturnType<T["handler"]>>;

/**
 * The line shown next to Track for roles with geogrid:cost: what one daily Google check costs (the SERP task price with the
 * organization's markup), or that the customer's own key pays. Null when the settings cannot be read. Server only; the
 * strings come from the staff-only seoKeywordsCost namespace.
 */
export async function trackPriceLine(): Promise<string | null> {
  const settings = await geogrid_settings_get({});
  if (!settings.ok) return null;
  const s = settings.data as Handler<typeof geogridSettingsGet>;
  const tc = await getTranslations("seoKeywordsCost");
  return s.weeklyRefreshOwnKey ? tc("track.byo") : tc("track.price", { price: `$${trackCheckPriceUsd({ markupPercent: s.markupPercent, speed: s.defaultSpeed }).toFixed(4)}` });
}
