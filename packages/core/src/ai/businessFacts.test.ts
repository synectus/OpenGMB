import { describe, expect, it } from "vitest";
import {
  categoryLabel,
  descriptionFactLines,
  FACT_CAPS,
  nonBrandKeywords,
  replyFactLines,
  withCallerFacts,
  type BusinessFacts,
} from "./businessFacts";

/** A made-up business shaped like a real production case: an auto body shop in southwest Houston. */
export const LONE_STAR: BusinessFacts = {
  name: "Lone Star Collision",
  city: "Houston",
  area: "Southwest Houston",
  primaryCategory: "auto body shop",
  additionalCategories: ["collision repair", "car painting", "auto glass shop", "towing service"],
  services: [
    { name: "Collision repair", description: "Dent, crease and panel repair for every make." },
    { name: "ADAS calibration", description: "In-house camera and sensor calibration after a repair." },
    { name: "Paintless dent removal", description: null },
    { name: "24/7 towing", description: null },
  ],
  places: ["Bellaire, TX", "Sugar Land, TX"],
  openingYear: 2003,
  attributes: ["spanish spoken"],
  currentDescription:
    "Family owned for 21 years. Free estimates, insurance claim help, in-house ADAS calibration, 24/7 towing. Se habla español.",
};

describe("categoryLabel", () => {
  it("turns a Google id into plain words and leaves free text alone", () => {
    expect(categoryLabel("categories/gcid:auto_body_shop")).toBe("auto body shop");
    expect(categoryLabel("Dentist")).toBe("Dentist");
  });
});

const biz = (name: string, o: Partial<BusinessFacts> = {}): BusinessFacts => ({
  ...LONE_STAR, name, city: "Leeds", area: null, primaryCategory: null, additionalCategories: [], services: [], places: [], ...o,
});

describe("nonBrandKeywords", () => {
  it("drops every term that holds the brand, keeps generic and local searches", () => {
    const out = nonBrandKeywords(
      [
        "lone star", "lone star collision", "lone star collision houston", "lone star collision near me",
        "lone star collision reviews", "lone star body shop", "collision repair houston", "auto body shop near me", "adas calibration",
      ],
      LONE_STAR,
    );
    expect(out).toEqual(["collision repair houston", "auto body shop near me", "adas calibration"]);
  });
  it("canary: a business-name search is dropped, a service search is kept", () => {
    const f = { ...LONE_STAR, name: "Zeta Collision" };
    expect(nonBrandKeywords(["zeta", "zeta collision houston", "collision repair"], f)).toEqual(["collision repair"]);
  });
  it("a search that shares only generic words with the name stays", () => {
    expect(nonBrandKeywords(["bright smile", "bright smile dental", "dental implants", "dental"], biz("Bright Smile Dental", { primaryCategory: "dentist" })))
      .toEqual(["dental implants", "dental"]);
    expect(nonBrandKeywords(["bright smile reviews", "bright smile houston", "bright smile"], biz("Bright Smile Dental", { primaryCategory: "dentist" })))
      .toEqual([]);
    expect(nonBrandKeywords(["smith and sons", "smith sons plumbing", "smith", "plumber near me", "emergency plumbing"], biz("Smith and Sons Plumbing", { primaryCategory: "plumber" })))
      .toEqual(["smith", "plumber near me", "emergency plumbing"]);
    expect(nonBrandKeywords(["smith plumbing", "smith plumbing leeds", "emergency plumbing near me"], biz("Smith Plumbing", { primaryCategory: "plumber" })))
      .toEqual(["emergency plumbing near me"]);
    expect(nonBrandKeywords(["family dentist near me", "family dental care", "dental care"], biz("Family Dental Care", { primaryCategory: "dentist" })))
      .toEqual(["family dentist near me", "dental care"]);
    expect(nonBrandKeywords(["physiotherapy clinic near me", "best physiotherapist near me", "best physiotherapy clinic"], biz("Best Physiotherapy Clinic", { primaryCategory: "physiotherapist" })))
      .toEqual(["physiotherapy clinic near me", "best physiotherapist near me"]);
  });
  it("a place in the name counts as generic when the business serves it, or is in it", () => {
    expect(nonBrandKeywords(["plumber katy", "katy plumbing pros"], biz("Katy Plumbing Pros", { primaryCategory: "plumber", places: ["Katy, TX"] })))
      .toEqual(["plumber katy"]);
    expect(nonBrandKeywords(["dentist houston", "houston smile dental"], biz("Houston Smile Dental", { primaryCategory: "dentist", city: "Bellaire", places: ["Houston, TX"] })))
      .toEqual(["dentist houston"]);
  });
  it("a brand that merely starts like a place name is still a brand", () => {
    expect(nonBrandKeywords(["parker plumbing reviews", "plumber parkersburg"], biz("Parker Plumbing", { city: "Parkersburg", primaryCategory: "plumber" })))
      .toEqual(["plumber parkersburg"]);
  });
});

describe("withCallerFacts", () => {
  it("caller categories replace ours (first is primary), services come first and keep our descriptions, current text is replaced", () => {
    const f = withCallerFacts(LONE_STAR, {
      categories: ["body shop", "painter"],
      services: ["adas calibration", "Wheel alignment"],
      currentDescription: "New text",
    });
    expect(f.primaryCategory).toBe("body shop");
    expect(f.additionalCategories).toEqual(["painter"]);
    expect(f.currentDescription).toBe("New text");
    expect(f.services.map((s) => s.name)).toEqual(["ADAS calibration", "Wheel alignment", "Collision repair", "Paintless dent removal", "24/7 towing"]);
    expect(f.services[0]!.description).toContain("camera");
  });
  it("nothing passed leaves the server facts", () => {
    expect(withCallerFacts(LONE_STAR, {})).toEqual(LONE_STAR);
  });
});

describe("prompt lines", () => {
  it("a description names category, city, areas, services, year and the owner's text", () => {
    const text = descriptionFactLines(LONE_STAR).join("\n");
    expect(text).toContain("Main category: auto body shop");
    expect(text).toContain("Located in: Southwest Houston, Houston");
    expect(text).toContain("Areas served: Bellaire, TX; Sugar Land, TX");
    expect(text).toContain("- ADAS calibration: In-house camera");
    expect(text).toContain("Opening year (as set on the profile): 2003");
    expect(text).toContain("Se habla");
  });
  it("lists are capped", () => {
    const many: BusinessFacts = {
      ...LONE_STAR,
      services: Array.from({ length: 40 }, (_, i) => ({ name: `Service ${i}`, description: "d".repeat(500) })),
      places: Array.from({ length: 30 }, (_, i) => `Place ${i}`),
      currentDescription: "x".repeat(9000),
    };
    const lines = descriptionFactLines(many);
    expect(lines.filter((l) => l.startsWith("- Service ")).length).toBe(FACT_CAPS.services);
    expect(lines.find((l) => l.startsWith("Areas served"))!.split(";").length).toBe(FACT_CAPS.places);
    expect(lines.join("\n").length).toBeLessThan(FACT_CAPS.currentDescriptionChars + 2500);
  });
  it("a reply gets type, city and at most five services", () => {
    expect(replyFactLines(LONE_STAR)).toEqual([
      "Business type: auto body shop",
      "City: Houston",
      "Main services: Collision repair; ADAS calibration; Paintless dent removal; 24/7 towing",
    ]);
  });
});
