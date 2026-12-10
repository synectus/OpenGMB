import { describe, expect, it } from "vitest";
import { FEED_CAP, aiRestrictedFrom, cardActions, feedItems, mergeById, weekRange } from "./this-week";

const r = (id: string, replyStage: string, rating: number | null = 5) => ({ id, replyStage, rating });

describe("feedItems", () => {
  it("canary: keeps needs_reply, draft and blocked, drops failed and everything settled", () => {
    const out = feedItems(
      [r("a", "failed"), r("b", "needs_reply"), r("c", "draft"), r("d", "waiting_approval"), r("e", "blocked"), r("f", "not_wanted")],
      false,
      3,
    );
    expect(out.cards.map((c) => c.id)).toEqual(["b", "c", "e"]);
    expect(out.more).toBe(false);
  });
  it("pins 1 to 3 star reviews first, then the rest, each newest first", () => {
    const out = feedItems([r("new5", "needs_reply", 5), r("new1", "draft", 1), r("old3", "needs_reply", 3), r("new4", "needs_reply", 4), r("none", "needs_reply", null)], false, 3);
    expect(out.cards.map((c) => c.id)).toEqual(["new1", "old3", "new5", "new4", "none"]);
  });
  it("caps the cards and says more is waiting; a low-rated review still beats the cap", () => {
    const items = [...Array.from({ length: FEED_CAP + 2 }, (_, i) => r(`r${i}`, "needs_reply", 5)), r("late-low", "needs_reply", 2)];
    const out = feedItems(items, false, 3);
    expect(out.cards).toHaveLength(FEED_CAP);
    expect(out.cards[0]!.id).toBe("late-low");
    expect(out.more).toBe(true);
  });
  it("a further page also means more", () => {
    expect(feedItems([r("a", "needs_reply")], true, 3).more).toBe(true);
  });
});

describe("mergeById", () => {
  it("keeps the first copy of each id, in order", () => {
    expect(mergeById([{ id: "a" }, { id: "b" }], [{ id: "b" }, { id: "c" }]).map((x) => x.id)).toEqual(["a", "b", "c"]);
  });
});

describe("weekRange", () => {
  it("is seven days back, and a minute past now", () => {
    const now = Date.UTC(2026, 11, 6, 12);
    expect(weekRange(now)).toEqual({ from: "2026-11-29T12:00:00.000Z", to: "2026-12-06T12:01:00.000Z" });
  });
});

describe("aiRestrictedFrom", () => {
  it("is restricted when the lookup failed (the safe side), and as the location says otherwise", () => {
    expect(aiRestrictedFrom({ ok: false })).toBe(true);
    expect(aiRestrictedFrom({ ok: true, data: { restricted: true } })).toBe(true);
    expect(aiRestrictedFrom({ ok: true, data: { restricted: false } })).toBe(false);
  });
});

describe("cardActions", () => {
  const draft = { canSubmit: true, canEdit: true };
  it("a draft: Post for an approver, Send for someone who cannot approve; never the AI button", () => {
    expect(cardActions({ draft, canDraft: true, canApprove: true, aiRestricted: false })).toMatchObject({ primary: "post", edit: true, draftWithAi: false, write: false, noReply: true });
    expect(cardActions({ draft, canDraft: true, canApprove: false, aiRestricted: false }).primary).toBe("send");
  });
  it("no draft: Write reply, and Draft with AI only where AI is not restricted", () => {
    expect(cardActions({ draft: null, canDraft: true, canApprove: true, aiRestricted: false })).toMatchObject({ primary: null, draftWithAi: true, write: true });
    expect(cardActions({ draft: null, canDraft: true, canApprove: true, aiRestricted: true })).toMatchObject({ draftWithAi: false, write: true });
  });
  it("a person who cannot draft sees no buttons", () => {
    expect(cardActions({ draft: null, canDraft: false, canApprove: false, aiRestricted: false })).toEqual({ primary: null, edit: false, draftWithAi: false, write: false, noReply: false });
  });
});
