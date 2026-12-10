import { describe, expect, it } from "vitest";
import { modeSwitchFor, ownerNavFor } from "./owner-nav";

describe("ownerNavFor", () => {
  it("is on only for an explicit own_business answer (denominator 3 kinds)", () => {
    const kinds = ["own_business", "agency", null] as const;
    const on = kinds.filter((k) => ownerNavFor(k, ["a"]) !== undefined);
    console.log(`${kinds.length} account kinds, ${on.length} get the owner nav`);
    expect(on).toEqual(["own_business"]);
  });

  it("opens the one location's page, else the Locations list", () => {
    expect(ownerNavFor("own_business", ["loc-1"])).toEqual({ profileHref: "/locations/loc-1" });
    expect(ownerNavFor("own_business", [])).toEqual({ profileHref: "/locations" });
    expect(ownerNavFor("own_business", ["a", "b"])).toEqual({ profileHref: "/locations" });
  });
});

describe("modeSwitchFor (who gets the menu switch)", () => {
  it("only the owner role, never an admin or a manager", () => {
    for (const role of ["admin", "manager", "client_approver", "client_viewer"]) expect(modeSwitchFor({ role, kind: "own_business", workspaces: 1 }), role).toBeNull();
    expect(modeSwitchFor({ role: "owner", kind: "own_business", workspaces: 1 })).toBe("agency");
  });

  it("offers the simple menu only with at most one client (denominator 3 kinds x 3 client counts)", () => {
    const rows = (["agency", null] as const).flatMap((kind) => [0, 1, 4].map((workspaces) => [kind, workspaces, modeSwitchFor({ role: "owner", kind, workspaces })] as const));
    console.log(`${rows.length} cases, ${rows.filter((r) => r[2]).length} offered`);
    expect(rows.filter((r) => r[2] === "own_business").map((r) => [r[0], r[1]])).toEqual([["agency", 0], ["agency", 1], [null, 0], [null, 1]]);
    expect(modeSwitchFor({ role: "owner", kind: "agency", workspaces: 4 })).toBeNull();
    expect(modeSwitchFor({ role: "owner", kind: null, workspaces: 4 })).toBeNull();
  });

  it("an owner already on the simple menu can always go back, whatever the client count", () => {
    expect(modeSwitchFor({ role: "owner", kind: "own_business", workspaces: 5 })).toBe("agency");
  });
});
