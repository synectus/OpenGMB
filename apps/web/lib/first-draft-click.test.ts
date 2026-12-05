import { describe, expect, it } from "vitest";
import { firstDraftCard, firstDraftClickResult, type FirstDraftState } from "./first-draft-click";

describe("firstDraftClickResult (FX5)", () => {
  it("an AI failure after the second try releases the button and names the localized line", () => {
    expect(firstDraftClickResult({ ok: true, data: { blockedRuleIds: ["AI.notes"] } })).toEqual({ message: null, aiKey: "notes", pending: false });
    expect(firstDraftClickResult({ ok: true, data: { blockedRuleIds: ["AI.stopped"] } }).aiKey).toBe("stopped");
  });
  it("a drafted or guardrail-blocked outcome shows no message and still releases the button", () => {
    expect(firstDraftClickResult({ ok: true, data: { blockedRuleIds: [] } })).toEqual({ message: null, aiKey: null, pending: false });
    expect(firstDraftClickResult({ ok: true, data: { blockedRuleIds: ["U7.url"] } }).aiKey).toBeNull();
  });
  it("a failed call shows its message", () => {
    expect(firstDraftClickResult({ ok: false, error: { message: "boom" } })).toEqual({ message: "boom", aiKey: null, pending: false });
  });
});

describe("firstDraftCard (FX10)", () => {
  const fresh: FirstDraftState = { used: false, reviewId: "r1", replyStatus: null, aiReady: true, everDrafted: false };
  it("offers the free draft to an organization that never drafted (canary: the offer exists)", () => {
    expect(firstDraftCard(fresh, true, true)).toBe("offer");
    expect(firstDraftCard({ ...fresh, reviewId: null }, true, true)).toBe("none");
  });
  it("shows neither the offer nor the hint once the organization has ever had a reply or an AI draft, even with the free draft unused", () => {
    expect(firstDraftCard({ ...fresh, everDrafted: true }, true, true)).toBeNull();
    expect(firstDraftCard({ ...fresh, reviewId: null, everDrafted: true }, true, true)).toBeNull();
  });
  it("still shows the result of a used free draft", () => {
    expect(firstDraftCard({ ...fresh, used: true, replyStatus: "draft", everDrafted: true }, true, true)).toBe("ready");
    expect(firstDraftCard({ ...fresh, used: true, everDrafted: true }, true, true)).toBe("blocked");
  });
  it("shows nothing to someone who cannot draft", () => {
    expect(firstDraftCard(fresh, false, true)).toBeNull();
  });
});
