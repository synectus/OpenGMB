import { SEO_BUSINESSES, SEO_PRICES } from "../../config/seo";
import type { MapsListing } from "../keywords/transport";

/** One business of a finder result: what a Quick scan needs (name, place id, centre) and what a person needs to tell two apart. */
export type Business = {
  name: string;
  placeId: string;
  address: string | null;
  category: string | null;
  rating: number | null;
  reviewCount: number | null;
  lat: number;
  lng: number;
};

/** Listings without a place id or a position cannot start a Quick scan: they are left out. */
export function mapListings(items: MapsListing[]): Business[] {
  const seen = new Set<string>();
  const out: Business[] = [];
  for (const i of items) {
    const placeId = i.place_id?.trim();
    const name = i.title?.trim();
    if (!placeId || !name || typeof i.latitude !== "number" || typeof i.longitude !== "number" || seen.has(placeId)) continue;
    seen.add(placeId);
    out.push({
      name,
      placeId,
      address: i.address?.trim() || null,
      category: i.category?.trim() || null,
      rating: typeof i.rating?.value === "number" ? i.rating.value : null,
      reviewCount: typeof i.rating?.votes_count === "number" ? i.rating.votes_count : null,
      lat: i.latitude,
      lng: i.longitude,
    });
  }
  return out;
}

/** DataForSEO cost upper bound (USD, before markup) of one search: one Maps SERP per 100 results of depth. */
export const businessSearchEstimateUsd = () => SEO_PRICES.mapsLive.perSerpUsd * Math.ceil(SEO_BUSINESSES.depth / SEO_PRICES.mapsLive.resultsPerSerp);

const normalize = (keyword: string) => keyword.trim().toLowerCase().replace(/\s+/g, " ");
/** A repeat is the same words around the same spot (three decimals, about 100 m) in the same workspace. */
export const businessCacheKey = (p: { workspaceId: string; keyword: string; lat: number; lng: number }) =>
  ["business", "v1", p.workspaceId, normalize(p.keyword), p.lat.toFixed(3), p.lng.toFixed(3)].join("|");
export const normalizeBusinessKeyword = normalize;
