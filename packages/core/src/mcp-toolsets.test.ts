import { describe, expect, it } from "vitest";
import { actions } from "./actions";
import { DIRECTORY_EXCLUDED, SELECTABLE_TOOLSETS, TOOLSETS, directoryActions, toolsetActions, toolsetCounts, toolsetOf } from "./mcp-tool-meta";

const subsets = <T,>(xs: readonly T[]): T[][] => xs.reduce<T[][]>((acc, x) => [...acc, ...acc.map((s) => [...s, x])], [[]]);

describe("MCP tool sets", () => {
  it("every action belongs to exactly one tool set (canaries; fail on zero; counts printed)", () => {
    expect(actions.length).toBeGreaterThan(100); // fail on zero
    for (const a of actions) expect(TOOLSETS, a.name).toContain(toolsetOf(a.name));
    expect(toolsetOf("seo.keywords.research")).toBe("seo");
    expect(toolsetOf("posts.createDraft")).toBe("business_profile");
    expect(toolsetOf("reviews.list")).toBe("reviews");
    expect(toolsetOf("locations.center.get")).toBe("rank_tracking");
    expect(toolsetOf("apiTokens.current")).toBe("core");
    const full = toolsetCounts(actions);
    const dir = toolsetCounts(directoryActions(actions));
    for (const s of TOOLSETS) expect(full[s], s).toBeGreaterThan(0);
    expect(Object.values(full).reduce((a, b) => a + b, 0)).toBe(actions.length);
    console.log(`[toolsets] total ${actions.length}; tokens: ${JSON.stringify(full)} | connected apps (${directoryActions(actions).length}): ${JSON.stringify(dir)}`);
  });
  it("an unmapped group fails", () => expect(() => toolsetOf("brandNewGroup.thing")).toThrow(/tool set/));
  it("a selection only subtracts: always a subset of the list the connection already gets, core always kept", () => {
    for (const base of [actions, directoryActions(actions)]) {
      const names = new Set(base.map((a) => a.name));
      const core = base.filter((a) => toolsetOf(a.name) === "core").map((a) => a.name);
      expect(core.length).toBeGreaterThan(0);
      for (const sel of subsets(SELECTABLE_TOOLSETS)) {
        const got = toolsetActions(base, sel).map((a) => a.name);
        expect(got.every((n) => names.has(n))).toBe(true);
        expect(core.every((n) => got.includes(n))).toBe(true);
      }
      expect(toolsetActions(base, null)).toHaveLength(base.length);
      expect(toolsetActions(base, []).map((a) => a.name).sort()).toEqual([...core].sort());
      expect(toolsetActions(base, ["nonsense"]).map((a) => a.name).sort()).toEqual([...core].sort());
    }
  });
  it("no admin set, and no directory-excluded tool is ever served to a connected app", () => {
    expect(TOOLSETS as readonly string[]).not.toContain("admin");
    const excluded = Object.keys(DIRECTORY_EXCLUDED);
    expect(excluded.length).toBeGreaterThan(0);
    for (const sel of [null, ...subsets(SELECTABLE_TOOLSETS)]) {
      const got = toolsetActions(directoryActions(actions), sel).map((a) => a.name);
      expect(got.filter((n) => excluded.includes(n))).toEqual([]);
    }
  });
});
