import { describe, expect, it } from "vitest";
import { enT } from "./seo-keywords";
import { cellText, matrixRows, plannerChargedPrice, plannerHref, plannerState, plannerStateText, sameSelection, totalText, type MatrixCell } from "./seo-planner";

const c = (service: string, city: string, volume: number | null, sent = true): MatrixCell => ({ service, city, keyword: `${service} ${city}`, sent, volume });

describe("plannerHref", () => {
  it("round-trips through URLSearchParams", () => {
    const h = plannerHref({ ws: "w1", location: "l1", country: "AU" });
    expect(h.startsWith("/seo/planner?")).toBe(true);
    expect(Object.fromEntries(new URLSearchParams(h.split("?")[1]))).toEqual({ ws: "w1", location: "l1", country: "AU" });
    expect(plannerHref()).toBe("/seo/planner");
  });
});

describe("matrixRows", () => {
  const cells = [c("a", "x", 10), c("a", "y", null), c("b", "x", 5), c("b", "y", 7, false), c("c", "x", null), c("c", "y", null)];
  const m = matrixRows(["a", "b", "c"], ["x", "y"], cells);
  it("one row per service, one value per city, in order, with totals", () => {
    console.log("matrix rows", m.rows.length, "values per row", m.rows[0]!.cells.length);
    expect(m.rows.map((r) => r.service)).toEqual(["a", "b", "c"]);
    expect(m.rows.every((r) => r.cells.length === 2)).toBe(true);
    expect(m.rows.map((r) => r.total)).toEqual([10, 5, null]);
    expect(m.columnTotals).toEqual([15, null]);
    expect(m.grandTotal).toBe(15);
  });
  it("flags an unsent cell and never counts it", () => {
    expect(m.rows[1]!.cells[1]!.notChecked).toBe(true);
    expect(m.rows[0]!.cells[0]!.notChecked).toBe(false);
  });
  it("S1/S5: cells that share one keyword show the same number but are counted once in every total", () => {
    const k = (service: string, city: string, volume: number | null): MatrixCell => ({ service, city, keyword: "heating cooling austin", sent: true, volume });
    const two = matrixRows(["Heating + Cooling", "Heating Cooling"], ["Austin"], [k("Heating + Cooling", "Austin", 40), k("Heating Cooling", "Austin", 40)]);
    expect(two.rows.map((r) => r.cells[0]!.cell!.volume)).toEqual([40, 40]);
    expect(two.columnTotals).toEqual([40]);
    expect(two.grandTotal).toBe(40);
    const wide = matrixRows(["Plumber"], ["A", "B"], [{ ...c("Plumber", "A", 9), keyword: "p" }, { ...c("Plumber", "B", 9), keyword: "p" }]);
    expect(wide.rows[0]!.total).toBe(9);
    expect(wide.grandTotal).toBe(9);
  });
  it("a total over only nulls is null, not 0", () => {
    expect(matrixRows(["c"], ["x", "y"], [c("c", "x", null), c("c", "y", null)]).grandTotal).toBeNull();
  });
});

describe("cellText", () => {
  it("number, No data, Not checked", () => {
    expect(cellText(c("a", "x", 1234))).toBe("1,234");
    expect(cellText(c("a", "x", null))).toBe("No data");
    expect(cellText(c("a", "x", 5, false))).toBe("Not checked");
    expect(totalText(null)).toBe("No data");
  });
});

describe("sameSelection", () => {
  it("ignores order and case of services and the order of cities", () => {
    expect(sameSelection({ services: ["Crown", "bridge"], cities: ["A,x", "B,x"] }, { services: ["BRIDGE", " crown "], cities: ["B,x", "A,x"] })).toBe(true);
  });
  it("is false when one city differs", () => {
    expect(sameSelection({ services: ["a"], cities: ["A,x", "B,x"] }, { services: ["a"], cities: ["A,x", "C,x"] })).toBe(false);
  });
});

describe("plannerStateText", () => {
  it("never, running, no_data and failed are plain sentences with no status code", () => {
    const all = [
      ...plannerState(null, { pending: false, failed: false }),
      ...plannerState(null, { pending: true, failed: false }),
      ...plannerState({ note: "no_data" }, { pending: false, failed: false }),
      ...plannerState({ note: null }, { pending: false, failed: true }),
    ].map((s) => plannerStateText(s, enT, { country: "United States" }));
    expect(all).toHaveLength(4);
    for (const s of all) {
      expect(s.length).toBeGreaterThan(10);
      expect(s).not.toMatch(/no_data|queued|[A-Z_]{4,}/);
    }
    expect(all[2]).toContain("United States");
  });
  it("a finished result says nothing; the last result stays when a run is working", () => {
    expect(plannerState({ note: null }, { pending: false, failed: false })).toEqual([{ kind: "done" }]);
    expect(plannerState({ note: null }, { pending: true, failed: false })).toEqual([{ kind: "running" }]);
  });
  it("the cost is told only when something was charged", () => {
    const tc = ((k: string, v?: Record<string, string | number>) => `${k}:${v?.price ?? ""}`) as never;
    const t = ((k: string) => k) as never;
    expect(plannerStateText({ kind: "no_data" }, t, { country: "X", tc, price: plannerChargedPrice({ byo: false, chargedUsd: 0.12 }, (n) => `$${n}`) })).toBe("planner.noData:$0.12");
    expect(plannerChargedPrice({ byo: true, chargedUsd: 0 }, (n) => `$${n}`)).toBeUndefined();
    expect(plannerStateText({ kind: "no_data" }, t, { country: "X", tc, price: undefined })).toBe("planner.state.noData");
  });
});
