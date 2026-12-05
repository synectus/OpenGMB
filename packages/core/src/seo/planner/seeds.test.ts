import { describe, expect, it } from "vitest";
import { plannerSeeds } from "./seeds";

const free = (n: string) => ({ freeFormServiceItem: { category: "categories/gcid:plumber", label: { displayName: n } } });

describe("plannerSeeds", () => {
  it("reads free-form and structured services, categories and service areas", () => {
    const s = plannerSeeds({
      fields: {
        serviceItems: [free("Water heater repair"), { structuredServiceItem: { serviceTypeId: "job_type_id:drain_cleaning" } }, free("water heater repair"), free("  ")],
        categories: { primaryCategory: { name: "categories/gcid:dentist" }, additionalCategories: [{ name: "categories/gcid:plumber" }] },
        serviceArea: { businessType: "CUSTOMER_LOCATION_ONLY", places: { placeInfos: [{ placeName: "Austin, TX, USA", placeId: "a" }, { placeName: "Dallas, TX, USA", placeId: "b" }] } },
      },
    });
    expect(s.services).toEqual(["Water heater repair", "Drain cleaning"]);
    expect(s.categories).toEqual(["Dentist", "Plumber"]);
    expect(s.serviceAreas).toEqual(["Austin, TX, USA", "Dallas, TX, USA"]);
  });
  it("N2: invisible characters are removed from a profile service name", () => {
    const s = plannerSeeds({ fields: { serviceItems: [free("Water\u200b heater\u00a0repair"), free("water heater repair")] } });
    expect(s.services).toEqual(["Water heater repair"]);
  });
  it("gives three empty lists for nothing", () => {
    for (const v of [undefined, {}, { fields: {} }]) expect(plannerSeeds(v)).toEqual({ services: [], categories: [], serviceAreas: [] });
  });
  it("canary: 10 services, 1 category, 5 areas", () => {
    const s = plannerSeeds({
      fields: {
        serviceItems: Array.from({ length: 10 }, (_, i) => free(`Service ${i}`)),
        categories: { primaryCategory: { name: "categories/gcid:plumber" } },
        serviceArea: { businessType: "CUSTOMER_LOCATION_ONLY", places: { placeInfos: Array.from({ length: 5 }, (_, i) => ({ placeName: `City ${i}, TX, USA`, placeId: `p${i}` })) } },
      },
    });
    console.log("seeds", s.services.length, s.categories.length, s.serviceAreas.length);
    expect([s.services.length, s.categories.length, s.serviceAreas.length]).toEqual([10, 1, 5]);
  });
});
