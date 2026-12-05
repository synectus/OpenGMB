import { describe, expect, it } from "vitest";
import { estimateCostUsd, taskPriceUsd } from "@opengmb/core";
import { trackCheckPriceUsd } from "./track-price";

describe("Track price line", () => {
  it("equals what a scheduled keyword check charges, at the standard and the fast speed", () => {
    for (const speed of ["standard", "fast"] as const) {
      const scheduled = estimateCostUsd({ driverId: "dataforseo_serp", points: 1, keywordCount: 1, markupPercent: 28, speed });
      expect(trackCheckPriceUsd({ markupPercent: 28, speed })).toBe(scheduled);
    }
  });
  it("follows the speed: fast costs more than standard", () => {
    expect(taskPriceUsd("dataforseo_serp", "fast")).toBeGreaterThan(taskPriceUsd("dataforseo_serp", "standard"));
    expect(trackCheckPriceUsd({ markupPercent: 28, speed: "fast" })).toBeGreaterThan(trackCheckPriceUsd({ markupPercent: 28, speed: "standard" }));
  });
});
