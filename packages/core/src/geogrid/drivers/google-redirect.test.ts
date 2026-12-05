import { describe, expect, it } from "vitest";
import { parseSerpTaskGet } from "./dataforseo";
import type { DfsTaskGetResponse } from "./fixtures";
import { breadcrumbHost, isGoogleHost, isGoogleRedirect, organicCollectLine, shownPageUrl } from "./google-redirect";

const response = (items: unknown[]): DfsTaskGetResponse =>
  ({
    version: "x",
    status_code: 20000,
    status_message: "Ok.",
    tasks_count: 1,
    tasks: [{ id: "t1", status_code: 20000, status_message: "m", cost: 0, result: [{ keyword: "k", type: "organic", items_count: items.length, items }] }],
  }) as unknown as DfsTaskGetResponse;

const wrapped = (rank: number, breadcrumb: string | null) => ({
  type: "organic",
  rank_group: rank,
  rank_absolute: rank,
  title: `R${rank}`,
  domain: "google.com",
  url: `https://google.com/goto?url=CAES${rank}`,
  breadcrumb,
});

describe("Google redirect links", () => {
  it("recognises the redirect host and path only", () => {
    for (const u of ["https://google.com/goto?url=x", "https://www.google.com/goto?url=x", "https://www.google.co.in/goto?url=x", "https://www.google.com.au/goto"]) {
      expect(isGoogleRedirect(u), u).toBe(true);
    }
    for (const u of ["https://www.google.com/url?q=x", "https://www.google.com/search?q=goto", "https://notgoogle.com/goto", "https://google.com.evil.example/goto", "not a url", "", null, undefined]) {
      expect(isGoogleRedirect(u as string), String(u)).toBe(false);
    }
  });

  it("reads the site from the first breadcrumb segment, only when it is a URL", () => {
    expect(breadcrumbHost("https://www.Example.com › blog")).toBe("example.com");
    expect(breadcrumbHost("http://shop.example.com")).toBe("shop.example.com");
    expect(breadcrumbHost("230+ comments · 2 years ago")).toBeNull();
    expect(breadcrumbHost("")).toBeNull();
    expect(breadcrumbHost(null)).toBeNull();
    expect(breadcrumbHost("https://")).toBeNull();
  });

  it("also accepts a bare host as the first segment (L1)", () => {
    expect(breadcrumbHost("example.com")).toBe("example.com");
    expect(breadcrumbHost("www.Example.com")).toBe("example.com");
    expect(breadcrumbHost("example.com › about")).toBe("example.com");
    expect(breadcrumbHost("blog.example.co.uk › 2024 › post")).toBe("blog.example.co.uk");
  });

  it("text breadcrumbs still give null (L1)", () => {
    for (const t of ["230+ comments · 2 years ago", "2 years ago", "Reddit · r/seo", "r/seo", "1.5k views", "3.2 · 120 reviews", "Jan 5, 2024", "localhost", "192.168.0.1 › x", "no spaces.here but text"]) {
      expect(breadcrumbHost(t), t).toBeNull();
    }
  });

  it("credits a wrapped result to the breadcrumb's site; a text breadcrumb leaves the domain null; no url is stored", () => {
    const r = parseSerpTaskGet(response([wrapped(1, "https://www.synectus.example › services"), wrapped(2, "230+ comments · 2 years ago"), wrapped(3, null)]));
    expect(r.map((x) => x.domain)).toEqual(["synectus.example", null, null]);
    expect(r[0]!.url).toBeNull(); // a redirect is not the ranking page: no url is better than a wrapped one
  });

  it("leaves unwrapped results alone, even a real google-owned one", () => {
    const r = parseSerpTaskGet(
      response([
        { type: "organic", rank_group: 1, rank_absolute: 1, title: "Help", domain: "support.google.com", url: "https://support.google.com/a/answer/1", breadcrumb: "https://support.google.com › a" },
        { type: "organic", rank_group: 2, rank_absolute: 2, title: "Plain", domain: "plain.example", url: "https://plain.example/x", breadcrumb: "https://other.example" },
      ]),
    );
    expect(r.map((x) => x.domain)).toEqual(["support.google.com", "plain.example"]);
  });

  it("a local pack item with a wrapped link is unwrapped the same way", () => {
    const r = parseSerpTaskGet(response([{ type: "local_pack", rank_group: 1, rank_absolute: 1, title: "P", domain: "google.com", url: "https://www.google.com/goto?url=a", breadcrumb: "https://pack.example", cid: null, rating: null }]));
    expect(r[0]).toMatchObject({ kind: "local_pack", domain: "pack.example" });
  });
});

describe("organic item flags for the worker log", () => {
  it("marks wrapped links and results restored from a poisoned page, only on organic items", () => {
    const r = parseSerpTaskGet(
      response([
        wrapped(1, "https://a.example"),
        { type: "organic", rank_group: 2, rank_absolute: 2, title: "B", domain: "b.example", url: "https://b.example/", checks: ["from_web", "x"] },
        { type: "organic", rank_group: 3, rank_absolute: 3, title: "C", domain: "c.example", url: "https://c.example/" },
      ]),
    );
    expect(r.map((x) => [x.wrapped ?? false, x.fromWeb ?? false])).toEqual([[true, false], [false, true], [false, false]]);
  });
});

describe("organicCollectLine", () => {
  it("counts items, wrapped links, missing domains and restored results, and names no customer text", () => {
    const r = parseSerpTaskGet(
      response([wrapped(1, "https://secret-client.example"), wrapped(2, "text only"), { type: "organic", rank_group: 3, rank_absolute: 3, title: "T", domain: "c.example", url: "https://c.example/", checks: ["from_web"] }, { type: "local_pack", rank_group: 1, rank_absolute: 1, title: "P", domain: null, url: null, cid: null, rating: null }]),
    );
    const line = organicCollectLine("run-1", r, true);
    expect(line).toBe("[geogrid] run run-1 organic_collected items=3 wrapped=2 no_domain=1 google_domain=0 goto_asked=0 goto_resolved=0 target_found=true from_web=1");
    expect(line).not.toMatch(/secret-client|c\.example/);
  });
});

describe("shownPageUrl", () => {
  it("hides a stored redirect link (older rows) and keeps real pages", () => {
    expect(shownPageUrl("https://www.google.com/goto?url=CAES")).toBeNull();
    expect(shownPageUrl("https://a.example/x")).toBe("https://a.example/x");
    expect(shownPageUrl(null)).toBeNull();
  });
});

describe("google_domain in the log line (L2)", () => {
  it("counts items whose domain is still a Google host after parsing: another wrapper form shows up", () => {
    const r = parseSerpTaskGet(
      response([
        { type: "organic", rank_group: 1, rank_absolute: 1, title: "A", domain: "google.com", url: "https://www.google.com/url?q=https://a.example", breadcrumb: "https://a.example" }, // another wrapper form: not unwrapped
        { type: "organic", rank_group: 2, rank_absolute: 2, title: "B", domain: "www.google.co.in", url: "https://b.example/", breadcrumb: null },
        { type: "organic", rank_group: 3, rank_absolute: 3, title: "C", domain: "support.google.com", url: "https://support.google.com/x" },
        wrapped(4, "https://d.example"),
      ]),
    );
    expect(organicCollectLine("r", r, false)).toBe("[geogrid] run r organic_collected items=4 wrapped=1 no_domain=0 google_domain=2 goto_asked=0 goto_resolved=0 target_found=false from_web=0");
    expect(organicCollectLine("r", r, true, "seo-runs")).toMatch(/^\[seo-runs\] run r organic_collected items=4 /);
    expect(["google.com", "www.google.com.au", "google.de"].every(isGoogleHost)).toBe(true);
    expect(["support.google.com", "notgoogle.com", "google.com.evil.example", null, ""].some((d) => isGoogleHost(d))).toBe(false);
  });
});
