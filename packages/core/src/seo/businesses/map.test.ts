import { describe, expect, it } from "vitest";
import { SEO_PRICES } from "../../config/seo";
import { businessCacheKey, businessSearchEstimateUsd, mapListings } from "./map";

describe("SEO18 business listings", () => {
  it("keeps name, place id, address, rating and position; drops rows a Quick scan cannot use", () => {
    const rows = mapListings([
      { title: " Smile Dental ", place_id: "ChIJ0000000001", address: "1 Main St", category: "Dentist", latitude: 30.1, longitude: -97.7, rating: { value: 4.6, votes_count: 120 } },
      { title: "No place id", latitude: 1, longitude: 1 },
      { title: "No position", place_id: "ChIJ0000000002" },
      { title: "Duplicate", place_id: "ChIJ0000000001", latitude: 1, longitude: 1 },
      { title: "Bare", place_id: "ChIJ0000000003", latitude: 2, longitude: 3 },
    ]);
    expect(rows).toEqual([
      { name: "Smile Dental", placeId: "ChIJ0000000001", address: "1 Main St", category: "Dentist", rating: 4.6, reviewCount: 120, lat: 30.1, lng: -97.7 },
      { name: "Bare", placeId: "ChIJ0000000003", address: null, category: null, rating: null, reviewCount: null, lat: 2, lng: 3 },
    ]);
  });
  it("is one Maps SERP", () => {
    expect(businessSearchEstimateUsd()).toBe(SEO_PRICES.mapsLive.perSerpUsd);
  });
  it("cache key ignores case, spacing and the fourth decimal", () => {
    const a = businessCacheKey({ workspaceId: "w", keyword: "Dentist ", lat: 30.12341, lng: -97.7 });
    expect(a).toBe(businessCacheKey({ workspaceId: "w", keyword: "dentist", lat: 30.12349, lng: -97.7 }));
    expect(a).not.toBe(businessCacheKey({ workspaceId: "x", keyword: "dentist", lat: 30.1234, lng: -97.7 }));
  });
});
