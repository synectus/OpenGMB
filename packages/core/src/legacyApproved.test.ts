import { describe, expect, it } from "vitest";
import { legacyReplySkip } from "./reviews/legacy-approved";

describe("legacyReplySkip (OM1 Post all)", () => {
  it("canary: a clean reply on a review with no Google reply is not skipped", () => {
    expect(legacyReplySkip({ body: "Thank you for the kind words, we are glad you enjoyed your visit.", googleReply: null })).toBeNull();
  });
  it("skips a reply that still holds an AI's notes", () => {
    expect(legacyReplySkip({ body: "Rules: no em dash, 2 sentences.\nThanks so much for visiting.", googleReply: null })).toBe("notes");
  });
  it("skips a review that already has a reply on Google", () => {
    expect(legacyReplySkip({ body: "Thank you for visiting us.", googleReply: "Thanks!" })).toBe("already_replied");
  });
  it("notes win over an existing Google reply (the more serious reason)", () => {
    expect(legacyReplySkip({ body: "<thinking>x</thinking> Thanks", googleReply: "Thanks!" })).toBe("notes");
  });
});
