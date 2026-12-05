import { describe, expect, it } from "vitest";
import { AI_BLOCKS, aiBlockMessage, extractFinal, reasoningLeak, stopBlock } from "./clean-output";

/** A reply where the model saved its reasoning as the answer (the 2026-11-24 production shape, rewritten with fictional details). */
const REASONING_LEAK = `The reviewer is Sam? No, the review has no name given. So I cannot greet by name. Write reply.

Thanks so much for the kind words. The window seats are the best spot in the house, and the staff love seeing them full. We hope to see you for another cappuccino soon.

Wait, rules: no exclamation marks (none used), 2-4 sentences (3, fine). Avoid "so much"? fine. British spelling ... Let me check the second sentence isn't too long; fine.

Thanks for the kind words. The window seats are the best spot in the house, and the staff love seeing them full. We hope to see you for another cappuccino soon.`;

const CLEAN = "Thanks for the kind words. The window seats are the best spot in the house, and the staff love seeing them full. We hope to see you for another cappuccino soon.";

describe("reasoningLeak", () => {
  it("rejects the production-shaped reasoning leak", () => {
    expect(reasoningLeak(REASONING_LEAK)).not.toBeNull();
  });
  it.each([
    "Wait, I should not use the name.\n\nThanks for coming in.",
    "Thanks for visiting.\n\nThat is 2 sentences (fine).",
    "Australian spelling: colour. Thanks for visiting.",
    "<thinking>plan</thinking> Thanks for visiting.",
    "Here is the reply: no exclamation marks used.",
  ])("rejects reasoning or several drafts: %s", (t) => {
    expect(reasoningLeak(t)).not.toBeNull();
  });
  it("accepts ordinary texts", () => {
    expect(reasoningLeak(CLEAN)).toBeNull();
    expect(reasoningLeak("We wait for you every morning. Our flat white is made to order.\n\nCome in and say hello.")).toBeNull();
    expect(reasoningLeak("Visit us this week.\nBook a table today.")).toBeNull();
    expect(reasoningLeak("1. Spring menu\n\n2. Spring offer")).toBeNull();
  });
  it.each([
    "Please call us and let me make this right.",
    "Thank you for your feedback, so I will pass this on to the team.",
    "so I will pass this on to the team",
    "Thank you for coming in.\n\nThank you again for the kind words.",
    "Gracias por su visita.\n\nGracias de nuevo por sus palabras.",
    "आपकी समीक्षा के लिए धन्यवाद।\n\nआपका फिर से धन्यवाद, हम जल्द मिलेंगे।",
    "Thank you so much \ud83d\ude0a We loved having you in.",
    "Let me know if there is anything else we can do. Let's keep in touch.",
    "Let's count down to Christmas",
    "Let's check out our new menu",
    "Let me check with the team and call you back.",
    "so I can't wait to welcome you back",
    "Thank you for the feedback, so I need to ask the team.",
  ])("does not reject an ordinary reply: %s", (t) => {
    expect(reasoningLeak(t)).toBeNull();
  });
});

describe("extractFinal", () => {
  it("takes the one tagged text and drops everything around it", () => {
    expect(extractFinal(`Let me think.\n<final>${CLEAN}</final>\nDone.`)).toEqual({ text: CLEAN });
  });
  it("rejects text without a tag: the prompt requires one", () => {
    expect(extractFinal(CLEAN)).toEqual({ reject: "no tag" });
  });
  it("rejects two tagged drafts and a tag that never closes", () => {
    expect(extractFinal(`<final>${CLEAN}</final> <final>${CLEAN}</final>`)).toHaveProperty("reject");
    expect(extractFinal(`<final>${CLEAN}`)).toHaveProperty("reject");
  });
  it("rejects an empty tag", () => {
    expect(extractFinal("<final>  </final>")).toHaveProperty("reject");
  });
});

describe("stopBlock", () => {
  it("accepts only end_turn and stop_sequence", () => {
    expect(stopBlock("end_turn")).toBeNull();
    expect(stopBlock("stop_sequence")).toBeNull();
    expect(stopBlock("max_tokens")).toBe(AI_BLOCKS.outOfRoom);
    expect(stopBlock("refusal")).toBe(AI_BLOCKS.declined);
    for (const other of ["pause_turn", "tool_use", "something_new"]) expect(stopBlock(other)).toBe(AI_BLOCKS.stopped);
  });
  it("has a plain line for every block id", () => {
    for (const b of Object.values(AI_BLOCKS)) expect(aiBlockMessage(b.id)).toBe(b.message);
    expect(aiBlockMessage("U4")).toBeNull();
  });
});
