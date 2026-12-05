import { describe, expect, it } from "vitest";
import { postNow } from "./post-now";

const ok = (data: unknown) => Promise.resolve({ ok: true as const, data });

describe("postNow", () => {
  it("canary: an approved outcome is posted, with one call", async () => {
    let calls = 0;
    const r = await postNow({ submit: () => (calls++, ok({ outcome: "approved" })) });
    expect(r.kind).toBe("posted");
    expect(calls).toBe(1);
  });
  it("stops when a rule blocks or a warning needs a tick", async () => {
    for (const outcome of ["blocked", "needs_acknowledgement"]) {
      expect((await postNow({ submit: () => ok({ outcome }) })).kind).toBe("stopped");
    }
  });
  it("leaves it waiting when it was only submitted", async () => {
    expect((await postNow({ submit: () => ok({ outcome: "pending_approval" }) })).kind).toBe("waiting");
  });
  it("reports the error", async () => {
    const error = { code: "FORBIDDEN", message: "no" };
    expect(await postNow({ submit: () => Promise.resolve({ ok: false, error }) })).toEqual({ kind: "error", error });
  });
});
