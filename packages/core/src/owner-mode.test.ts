import { describe, expect, it } from "vitest";
import { HOME_OWNER_MAX_LOCATIONS, isOwnerMode } from "./owner-mode";

describe("isOwnerMode", () => {
  const cases: [string, "own_business" | "agency" | null, number, boolean][] = [
    ["own business with one location", "own_business", 1, true],
    ["own business with many locations: the answer wins", "own_business", 40, true],
    ["agency with one location: the answer wins", "agency", 1, false],
    ["agency with no location yet", "agency", 0, false],
    ["no answer, no location", null, 0, true],
    ["no answer, at the limit", null, HOME_OWNER_MAX_LOCATIONS, true],
    ["no answer, one over the limit", null, HOME_OWNER_MAX_LOCATIONS + 1, false],
  ];
  it.each(cases)("%s", (_n, accountKind, activeLocations, want) => {
    expect(isOwnerMode({ accountKind, activeLocations })).toBe(want);
  });
  it("canary: the limit is 3 (Home's layout rule)", () => expect(HOME_OWNER_MAX_LOCATIONS).toBe(3));
});
