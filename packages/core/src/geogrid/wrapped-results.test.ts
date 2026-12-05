import { describe, expect, it, vi } from "vitest";
import { parseSerpTaskGet } from "./drivers/dataforseo";
import type { DfsTaskGetResponse } from "./drivers/fixtures";
import { resolvePointResult } from "./drivers";
import { pointResultFor } from "./run";

// The production case of 2026-11-20: every organic item reported as google.com, wrapped links, URL breadcrumbs.
const item = (rank: number, breadcrumb: string) => ({
  type: "organic",
  rank_group: rank,
  rank_absolute: rank,
  title: `R${rank}`,
  domain: "google.com",
  url: `https://www.google.com/goto?url=CAES${rank}`,
  breadcrumb,
});
const results = parseSerpTaskGet({
  version: "x",
  status_code: 20000,
  status_message: "Ok.",
  tasks_count: 1,
  tasks: [{ id: "t", status_code: 20000, status_message: "m", cost: 0, result: [{ keyword: "synectus", type: "organic", items_count: 4, items: [item(1, "https://www.synectus.example › about"), item(2, "https://other.example › x"), item(3, "230+ comments"), item(4, "https://blog.synectus.example")] }] }],
} as unknown as DfsTaskGetResponse);

it("a wrapped result carries no url at all (the real page is unknown); an unwrapped one keeps its url", () => {
  expect(results.map((r) => r.url)).toEqual([null, null, null, null]);
  expect(results.every((r) => r.wrapped === true)).toBe(true);
});

describe("a wrapped result is credited to the right site everywhere", () => {
  it("K4: resolvePointResult finds the business's organic position", () => {
    expect(results.every((r) => r.domain !== "google.com")).toBe(true);
    expect(resolvePointResult(results, { name: "Synectus", placeId: null, domain: "synectus.example" })).toMatchObject({ organicRank: 1, organicUrl: null }); // the redirect is never stored as the ranking page; the position still counts
  });
  it("SEO7: pointResultFor gives position 1; a subdomain and an unknown site do not count", () => {
    const cfg = (d: string) => ({ kind: "site_rank", targetDomain: d }) as never;
    const target = { name: "x", placeId: null };
    expect(pointResultFor(cfg("synectus.example"), results, target)).toMatchObject({ organicRank: 1, organicUrl: null });
    expect(pointResultFor(cfg("other.example"), results, target)).toMatchObject({ organicRank: 2 });
    expect(pointResultFor(cfg("nothere.example"), results, target)).toMatchObject({ organicRank: null });
  });
  it("live results view: the own position is 1 and no item names google.com", () => {
    const own = resolvePointResult(results, { name: "\u0000", placeId: null, domain: "synectus.example" });
    expect(own.organicRank).toBe(1);
    expect(results.map((r) => r.domain)).toEqual(["synectus.example", "other.example", null, "blog.synectus.example"]);
  });
});

describe("the worker log line is not written while the result is computed (L3)", () => {
  it("pointResultFor itself logs nothing: the line is written by the caller after the transaction commits", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      pointResultFor({ kind: "site_rank", targetDomain: "synectus.example" } as never, results, { name: "x", placeId: null });
      pointResultFor({ kind: "keyword_rank" } as never, results, { name: "x", placeId: null, domain: "synectus.example" });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
