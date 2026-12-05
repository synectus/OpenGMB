import { describe, expect, it } from "vitest";
import { pathnameTemplate, routePattern, setBrowserRoute, getBrowserRoute } from "./error-route";

describe("routePattern (server)", () => {
  it("drops route groups, slots and the file name", () => {
    expect(routePattern("/(app)/reviews/[id]/page")).toBe("/reviews/[id]");
    expect(routePattern("/api/v1/[...path]/route")).toBe("/api/v1/[...path]");
    expect(routePattern("/(site)/page")).toBe("/");
    expect(routePattern("/(app)/@modal/clients/[workspaceId]/page")).toBe("/clients/[workspaceId]");
  });
  it("undefined input stays undefined", () => {
    expect(routePattern(undefined)).toBeUndefined();
    expect(routePattern("reviews")).toBeUndefined();
  });
});

describe("pathnameTemplate (browser)", () => {
  const id = "9f1c2d3e-0000-4000-8000-00000000abcd";
  it("swaps param values for their names, never keeps the id", () => {
    const t = pathnameTemplate(`/reviews/${id}`, { id });
    expect(t).toBe("/reviews/[id]");
    expect(t).not.toContain(id);
    expect(pathnameTemplate(`/clients/${id}/locations/abc`, { workspaceId: id, loc: "abc" })).toBe("/clients/[workspaceId]/locations/[loc]");
  });
  it("catch-all params", () => {
    expect(pathnameTemplate("/docs/a/b/c", { slug: ["a", "b", "c"] })).toBe("/docs/[...slug]");
  });
  it("a static page and a null pathname", () => {
    expect(pathnameTemplate("/settings/health", {})).toBe("/settings/health");
    expect(pathnameTemplate("/settings/health", null)).toBe("/settings/health");
    expect(pathnameTemplate(null, {})).toBeUndefined();
  });
  it("holds the current route", () => {
    setBrowserRoute("/x/[id]");
    expect(getBrowserRoute()).toBe("/x/[id]");
    setBrowserRoute(undefined);
  });
});
