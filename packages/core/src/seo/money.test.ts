import { describe, expect, it } from "vitest";
import { chargeShownUsd } from "./money";

describe("chargeShownUsd (whole cents, rounded up)", () => {
  it("rounds the provider cost plus markup up to a whole cent", () => {
    expect(chargeShownUsd(0.002, 28)).toBe(0.01);
    expect(chargeShownUsd(0.024, 28)).toBe(0.04);
    expect(chargeShownUsd(0.114, 28)).toBe(0.15);
    expect(chargeShownUsd(0.042, 0)).toBe(0.05);
  });
  it("is 0 for a zero cost", () => {
    expect(chargeShownUsd(0, 28)).toBe(0);
  });
});
