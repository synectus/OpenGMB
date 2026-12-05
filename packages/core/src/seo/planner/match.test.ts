import { afterAll, describe, expect, it, vi } from "vitest";
import { inArray } from "drizzle-orm";
import { createDb, dfsGeoLocations } from "@opengmb/db";
import { fixtureKeywordTransport, type KeywordTransport } from "../keywords/transport";
import { matchServiceAreas } from "./match";

vi.setConfig({ testTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
const CODES = [9100001, 9100002, 9100003, 9100004, 9100005, 9100006, 9100007, 9100008, 9100009, 9100010, 9100011];
afterAll(async () => { await db.delete(dfsGeoLocations).where(inArray(dfsGeoLocations.locationCode, CODES)); await sql.end(); });

describe("matchServiceAreas", () => {
  it("fixture: Austin matches, a State does not", async () => {
    const m = await matchServiceAreas(db, { countryIso: "US", names: ["Austin, TX, USA", "Texas"], transport: fixtureKeywordTransport() });
    expect(m[0]).toEqual({ placeName: "Austin, TX, USA", match: "Austin,Texas,United States", candidates: [] });
    expect(m[1]).toMatchObject({ match: null, candidates: [] });
  });
  it("live with stored rows: same-name cities are unmatched with candidates; one City among others matches; no provider call", async () => {
    const iso = "AU";
    const rows = [
      { locationCode: 9100001, locationName: "Springfield,Queensland,Australia", locationType: "City" },
      { locationCode: 9100002, locationName: "Springfield,Victoria,Australia", locationType: "City" },
      { locationCode: 9100003, locationName: "Perth,Western Australia,Australia", locationType: "City" },
      { locationCode: 9100004, locationName: "Perth,Tasmania,Australia", locationType: "Suburb" },
      { locationCode: 9100005, locationName: "Hobart,Tasmania,Australia", locationType: "City" },
    ].map((r) => ({ ...r, countryIso: iso, fetchedAt: new Date() }));
    await db.insert(dfsGeoLocations).values(rows).onConflictDoNothing();
    const live: KeywordTransport = {
      ...fixtureKeywordTransport(),
      fixture: false,
      adsLocations: async () => {
        throw new Error("no provider call");
      },
    };
    const m = await matchServiceAreas(db, { countryIso: iso, names: ["Springfield", "Perth, WA", "Hobart", "Nowhereville", "Springfield, QLD", "Springfield, VIC"], transport: live });
    expect(m[0]!.match).toBeNull();
    expect(m[0]!.candidates).toEqual(["Springfield,Queensland,Australia", "Springfield,Victoria,Australia"]);
    expect(m[1]!.match).toBe("Perth,Western Australia,Australia");
    expect(m[2]!.match).toBe("Hobart,Tasmania,Australia");
    expect(m[3]).toMatchObject({ match: null, candidates: [] });
    // The region code resolves through the abbreviation table: QLD is Queensland, VIC is Victoria.
    expect(m[4]!.match).toBe("Springfield,Queensland,Australia");
    expect(m[5]!.match).toBe("Springfield,Victoria,Australia");
  });
  it("N4: a region in the name decides between same-named cities and is never matched across", async () => {
    const iso = "US";
    const rows = [
      { locationCode: 9100006, locationName: "Hollywood,Florida,United States", locationType: "City" },
      { locationCode: 9100008, locationName: "Pasadena,Texas,United States", locationType: "City" },
      { locationCode: 9100007, locationName: "Hollywood,California,United States", locationType: "City" },
    ].map((r) => ({ ...r, countryIso: iso, fetchedAt: new Date() }));
    await db.insert(dfsGeoLocations).values(rows).onConflictDoNothing();
    const live: KeywordTransport = { ...fixtureKeywordTransport(), fixture: false };
    const m = await matchServiceAreas(db, { countryIso: iso, names: ["Hollywood, FL, USA", "Hollywood, California, USA", "Hollywood, TX, USA", "Hollywood", "Hollywood, Florida", "Pasadena, CA, USA", "Pasadena, TX, USA"], transport: live });
    expect(m[0]!.match).toBe("Hollywood,Florida,United States");
    expect(m[1]!.match).toBe("Hollywood,California,United States");
    expect(m[2]).toEqual({ placeName: "Hollywood, TX, USA", match: null, candidates: ["Hollywood,Florida,United States", "Hollywood,California,United States"] });
    expect(m[3]!.match).toBeNull();
    expect(m[4]!.match).toBe("Hollywood,Florida,United States");
    expect(m[5]).toMatchObject({ match: null, candidates: ["Pasadena,Texas,United States"] });
    expect(m[6]!.match).toBe("Pasadena,Texas,United States");
  });
  it("S3: a provider failure while refreshing the city list is not an error: the stored rows are used, none means not matched", async () => {
    const stale = new Date(Date.now() - 40 * 86_400_000);
    await db.insert(dfsGeoLocations).values({ countryIso: "NZ", locationCode: 9100009, locationName: "Napier,Hawke's Bay,New Zealand", locationType: "City", fetchedAt: stale }).onConflictDoNothing();
    const down: KeywordTransport = {
      ...fixtureKeywordTransport(),
      fixture: false,
      adsLocations: async () => {
        throw new Error("DataForSEO is down");
      },
    };
    const m = await matchServiceAreas(db, { countryIso: "NZ", names: ["Napier"], transport: down });
    expect(m[0]!.match).toBe("Napier,Hawke's Bay,New Zealand");
    const none = await matchServiceAreas(db, { countryIso: "AE", names: ["Dubai"], transport: down });
    expect(none).toEqual([{ placeName: "Dubai", match: null, candidates: [] }]);
  });
  it("one City among other location types matches (a County of the same name does not stop the match)", async () => {
    const iso = "GB";
    await db.insert(dfsGeoLocations).values([
      { countryIso: iso, locationCode: 9100010, locationName: "Bath,England,United Kingdom", locationType: "City", fetchedAt: new Date() },
      { countryIso: iso, locationCode: 9100011, locationName: "Bath,Somerset,United Kingdom", locationType: "County", fetchedAt: new Date() },
    ]).onConflictDoNothing();
    const live: KeywordTransport = { ...fixtureKeywordTransport(), fixture: false };
    const m = await matchServiceAreas(db, { countryIso: iso, names: ["Bath"], transport: live });
    expect(m[0]).toEqual({ placeName: "Bath", match: "Bath,England,United Kingdom", candidates: [] });
  });
});
