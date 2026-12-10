import { describe, expect, it } from "vitest";
import { toReviewItem, type ReviewRow } from "./queries";

const row = { id: "r", noReplyAt: new Date("2026-12-06T10:00:00Z"), noReplyByName: "Olive Owner", createTime: new Date(), updateTime: new Date(), replyComment: null } as unknown as ReviewRow;

describe("toReviewItem noReplyByName", () => {
  it("is shown to the team only; leaving the option out fails closed", () => {
    expect(toReviewItem(row, { team: true }).noReplyByName).toBe("Olive Owner");
    expect(toReviewItem(row, { team: false }).noReplyByName).toBeNull();
    expect(toReviewItem(row).noReplyByName).toBeNull();
  });
});
