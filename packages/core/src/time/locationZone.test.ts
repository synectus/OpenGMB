import { describe, expect, it } from "vitest";
import { AU_STATE_TIME_ZONE, COUNTRY_TIME_ZONE, US_STATE_TIME_ZONE } from "../config/time-zones";
import { commonZone, deriveLocationZone, effectiveZone, zoneCountry } from "./index";

describe("deriveLocationZone", () => {
  it("reads regionCode and administrativeArea of a storefront address", () => {
    expect(deriveLocationZone({ regionCode: "IN", administrativeArea: "Gujarat" })).toBe("Asia/Kolkata");
    expect(deriveLocationZone({ regionCode: "AU", administrativeArea: "Victoria" })).toBe("Australia/Melbourne");
    // A full US state name is still recognised as a two-zone state under a hand-set client zone in the same country.
    expect(deriveLocationZone({ regionCode: "US", administrativeArea: "Texas" }, { timeZone: "America/Denver", source: "manual" })).toBeNull();
    expect(deriveLocationZone({ regionCode: "US", administrativeArea: "California" }, { timeZone: "America/Denver", source: "manual" })).toBe("America/Los_Angeles");
    expect(deriveLocationZone({ regionCode: "AU", administrativeArea: "NSW" })).toBe("Australia/Sydney");
    expect(deriveLocationZone({ regionCode: "AU", administrativeArea: "WA" })).toBe("Australia/Perth");
    expect(deriveLocationZone({ regionCode: "US", administrativeArea: "TX" })).toBe("America/Chicago");
  });
  it("is null when nothing is known, so the workspace zone applies", () => {
    expect(deriveLocationZone({ regionCode: "FR" })).toBeNull();
    expect(deriveLocationZone({})).toBeNull();
    expect(deriveLocationZone(null)).toBeNull();
    expect(deriveLocationZone("nope")).toBeNull();
  });
});

describe("effectiveZone", () => {
  it("is the location's zone, else the workspace's", () => {
    expect(effectiveZone("Asia/Kolkata", "America/Chicago")).toBe("Asia/Kolkata");
    expect(effectiveZone(null, "America/Chicago")).toBe("America/Chicago");
    expect(effectiveZone(undefined, "UTC")).toBe("UTC");
  });
});

describe("commonZone", () => {
  it("is the shared zone, or null when they differ or there are none", () => {
    expect(commonZone(["Asia/Kolkata", "Asia/Kolkata"])).toBe("Asia/Kolkata");
    expect(commonZone(["Asia/Kolkata", "UTC"])).toBeNull();
    expect(commonZone([])).toBeNull();
  });
});

describe("deriveLocationZone with the client's zone", () => {
  const manual = (timeZone: string) => ({ timeZone, source: "manual" });
  const TX = { regionCode: "US", administrativeArea: "TX" };
  it("each location takes its own address's zone even when the client's zone was set by hand", () => {
    expect(deriveLocationZone({ regionCode: "AU", administrativeArea: "WA" }, manual("Australia/Sydney"))).toBe("Australia/Perth");
    expect(deriveLocationZone({ regionCode: "IN", administrativeArea: "Gujarat" }, manual("America/Chicago"))).toBe("Asia/Kolkata");
    expect(deriveLocationZone({ regionCode: "US", administrativeArea: "HI" }, manual("America/Chicago"))).toBe("Pacific/Honolulu");
    expect(deriveLocationZone({ regionCode: "US", administrativeArea: "CA" }, manual("America/Denver"))).toBe("America/Los_Angeles");
  });
  it("except an ambiguous address in the client's own country: the hand-set zone applies (El Paso in a Denver client)", () => {
    expect(deriveLocationZone(TX, manual("America/Denver"))).toBeNull();
    for (const area of ["TX", "TN", "KY", "FL", "ID", "OR", "ND", "SD", "NE", "KS", "IN", "MI"]) {
      expect(deriveLocationZone({ regionCode: "US", administrativeArea: area }, manual("America/New_York")), area).toBeNull();
      expect(deriveLocationZone({ regionCode: "US", administrativeArea: area }, manual("Europe/London")), area).toBe(deriveLocationZone({ regionCode: "US", administrativeArea: area }));
    }
    // only a country fallback applied (no state match)
    expect(deriveLocationZone({ regionCode: "AU" }, manual("Australia/Perth"))).toBeNull();
    expect(deriveLocationZone({ regionCode: "US", administrativeArea: "??" }, manual("America/Denver"))).toBeNull();
    expect(deriveLocationZone({ regionCode: "GB" }, manual("Europe/London"))).toBeNull();
    expect(deriveLocationZone({ regionCode: "AU" }, manual("Europe/London"))).toBe("Australia/Sydney");
  });
  it("a client zone we cannot place, or one nobody chose by hand, never holds the address back", () => {
    expect(deriveLocationZone(TX, manual("UTC"))).toBe("America/Chicago");
    expect(deriveLocationZone(TX, { timeZone: "America/Denver", source: "derived" })).toBe("America/Chicago");
    expect(deriveLocationZone(TX)).toBe("America/Chicago");
    expect(deriveLocationZone({ regionCode: "IN" }, manual("America/Detroit"))).toBe("Asia/Kolkata");
    expect(deriveLocationZone({ regionCode: "IN" }, manual("Pacific/Auckland"))).toBe("Asia/Kolkata");
  });
});

describe("zoneCountry", () => {
  it("knows every IANA zone's country, including ones the address tables lack", () => {
    expect(zoneCountry("America/Chicago")).toBe("US");
    expect(zoneCountry("America/Detroit")).toBe("US");
    expect(zoneCountry("Pacific/Auckland")).toBe("NZ");
    expect(zoneCountry("Australia/Perth")).toBe("AU");
    expect(zoneCountry("Asia/Kolkata")).toBe("IN");
    expect(zoneCountry("Asia/Calcutta")).toBe("IN");
    expect(zoneCountry("UTC")).toBeNull();
  });
  it("covers every zone the runtime lists (a miss would read as an unknown country), and agrees with the address tables", () => {
    const missing = Intl.supportedValuesOf("timeZone").filter((z) => zoneCountry(z) === null);
    expect(missing).toEqual([]);
    expect(Intl.supportedValuesOf("timeZone").length).toBeGreaterThan(300);
    for (const [c, z] of Object.entries(COUNTRY_TIME_ZONE)) expect(zoneCountry(z), `${c} ${z}`).toBe(c);
    for (const z of Object.values(US_STATE_TIME_ZONE)) expect(zoneCountry(z), z).toBe("US");
    for (const z of Object.values(AU_STATE_TIME_ZONE)) expect(zoneCountry(z), z).toBe("AU");
  });
});
