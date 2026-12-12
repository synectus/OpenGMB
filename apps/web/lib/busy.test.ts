import { describe, expect, it } from "vitest";
import { NO_ANSWER, whileBusy } from "./busy";

describe("whileBusy", () => {
  it("is busy during the work and idle after, and returns the result", async () => {
    const seen: boolean[] = [];
    const out = await whileBusy((b) => seen.push(b), async () => 7, () => {});
    expect(out).toBe(7);
    expect(seen).toEqual([true, false]);
  });
  it("canary: a rejected action still ends idle (so Close is enabled again) and reports the error", async () => {
    const seen: boolean[] = [];
    const errors: unknown[] = [];
    const out = await whileBusy((b) => seen.push(b), () => Promise.reject(new Error("fetch failed")), (e) => errors.push(e));
    expect(out).toBeUndefined();
    expect(seen).toEqual([true, false]);
    expect(errors).toHaveLength(1);
    expect(NO_ANSWER).toBe("network_error");
  });
});
