import { locationsSetStatus } from "@opengmb/core";
import { describe, expect, it } from "vitest";
import { BULK_MAX, bulkActions, keepVisible, tally, targetStatus, toggleAll, toggleOne, type BulkRow } from "./locations-bulk";
import { LOCATIONS_PAGE_SIZE } from "./locations";

const rows: BulkRow[] = [
  { id: "a", name: "Alpha", status: "active" },
  { id: "b", name: "Beta", status: "inactive" },
  { id: "c", name: "Gamma", status: "active" },
];

describe("bulk locations selection (FX13a)", () => {
  it("select all picks every row of the page, and again clears just those", () => {
    const all = toggleAll(["a", "b", "c"], new Set());
    expect([...all].sort()).toEqual(["a", "b", "c"]);
    expect(toggleAll(["a", "b", "c"], all).size).toBe(0);
    // A partly selected page becomes fully selected; ids from elsewhere are kept when clearing.
    expect([...toggleAll(["a", "b", "c"], new Set(["a"]))].sort()).toEqual(["a", "b", "c"]);
    expect([...toggleAll(["a", "b"], new Set(["a", "b", "z"]))]).toEqual(["z"]);
    expect(toggleAll([], new Set()).size).toBe(0);
  });

  it("toggles one row without changing the others", () => {
    const one = toggleOne("a", new Set(["b"]));
    expect([...one].sort()).toEqual(["a", "b"]);
    expect([...toggleOne("a", one)]).toEqual(["b"]);
  });

  it("offers only the buttons that apply, each with the ids it would change", () => {
    expect(bulkActions(rows, new Set())).toEqual([]);
    expect(bulkActions(rows, new Set(["a", "c"]))).toEqual([{ action: "remove", ids: ["a", "c"] }]);
    expect(bulkActions(rows, new Set(["b"]))).toEqual([{ action: "activate", ids: ["b"] }]);
    expect(bulkActions(rows, new Set(["a", "b"]))).toEqual([
      { action: "activate", ids: ["b"] },
      { action: "remove", ids: ["a"] },
    ]);
  });

  it("remove sets inactive; activate sets active; there is no unconfirmed bulk deactivate", () => {
    expect([targetStatus("activate"), targetStatus("remove")]).toEqual(["active", "inactive"]);
    for (const sel of [["a"], ["b"], ["a", "b", "c"]]) expect(bulkActions(rows, new Set(sel)).map((x) => x.action)).not.toContain("deactivate");
  });

  it("counts each result, so the summary can name every kind", () => {
    expect(
      tally([
        { locationId: "a", result: "updated" },
        { locationId: "b", result: "updated" },
        { locationId: "c", result: "conflict" },
        { locationId: "d", result: "not_found" },
        { locationId: "e", result: "unchanged" },
      ]),
    ).toEqual({ updated: 2, unchanged: 1, conflict: 1, not_found: 1 });
  });

  it("drops selected ids that left the page", () => {
    expect([...keepVisible(new Set(["a", "z"]), ["a", "b"])]).toEqual(["a"]);
  });

  it("the cap is core's setStatus cap, and a page of the list is within it", () => {
    const ids = (n: number) => Array.from({ length: n }, () => "11111111-1111-4111-8111-111111111111");
    expect(locationsSetStatus.input.safeParse({ locationIds: ids(BULK_MAX), status: "inactive" }).success).toBe(true);
    expect(locationsSetStatus.input.safeParse({ locationIds: ids(BULK_MAX + 1), status: "inactive" }).success).toBe(false);
    expect(LOCATIONS_PAGE_SIZE).toBeLessThanOrEqual(BULK_MAX);
  });
});
