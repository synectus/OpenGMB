import { describe, expect, it } from "vitest";
import { PLATFORM_EMAIL_BRAND } from "@opengmb/core";
import { renderDigest } from "./digest";

// OM8 canary: the agency and platform digest must not change when the owner variant is added. These are exact snapshots of
// renderDigest as it was before OM8 (committed before any digest edit). Update them only on purpose.
const items = [
  { kind: "google.new_review", locationName: "Houston Clinic - Downtown" },
  { kind: "review.negative", locationName: "Houston Clinic - Downtown" },
  { kind: "google.google_update", locationName: null },
];

describe("renderDigest (agency and platform) is unchanged by OM8", () => {
  it("platform render", () => {
    const r = renderDigest(items, "https://app.example.test");
    expect(r.subject).toBe("OpenGMB: 3 new notifications");
    expect(r).toMatchSnapshot();
  });
  it("one item, singular", () => {
    expect(renderDigest(items.slice(0, 1), "https://app.example.test")).toMatchSnapshot();
  });
  it("agency-branded render", () => {
    const r = renderDigest(items, "https://app.example.test", { brand: { ...PLATFORM_EMAIL_BRAND, agencyName: "Brightline Media" } } as never);
    expect(r.subject).toBe("Brightline Media: 3 new notifications");
    expect(r).toMatchSnapshot();
  });
});
