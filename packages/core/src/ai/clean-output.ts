/**
 * Keeps a model's thinking out of saved drafts. A draft is only ever the text inside exactly one <final> tag, and it
 * must then pass `reasoningLeak`. Production, 2026-11-24: Claude
 * Haiku 5.5 wrote its rule checks and two drafts into the text block of a review reply and we saved all of it.
 */

export const AI_LEAK_MESSAGE = "The AI wrote notes instead of a clean text, so nothing was saved. Try again.";

/**
 * A refused draft is not an error: the model was called and paid for, so the result is "blocked" with one of these rule
 * ids and the usage row is kept. apps/web/messages/ai-block-text.ts holds the same English lines (a test keeps them equal) plus Hindi and Spanish.
 */
export const AI_BLOCKS = {
  notes: { id: "AI.notes", message: AI_LEAK_MESSAGE },
  outOfRoom: { id: "AI.out_of_room", message: "The AI ran out of room, so nothing was saved. Try again." },
  declined: { id: "AI.declined", message: "The AI declined to write this; write it yourself or try again" },
  stopped: { id: "AI.stopped", message: "The AI stopped before it finished, so nothing was saved. Try again." },
  budget: { id: "AI.budget", message: "The monthly AI limit is reached, so the AI could not finish. Try again later." },
  credit: { id: "AI.credit", message: "There is not enough AI credit left, so the AI could not finish. Add credit on the Billing page." },
} as const;
export type AiBlock = (typeof AI_BLOCKS)[keyof typeof AI_BLOCKS];

/** For the tool descriptions of every draft action: what an AI.* rule id in blockedRuleIds means. */
export const AI_BLOCK_DOC = `A draft the AI itself failed to give is also status 'blocked' with NO text: blockedRuleIds AI.notes (it wrote notes instead of one clean text), AI.out_of_room (cut off), AI.declined (it declined), AI.stopped (it stopped early), AI.budget (a monthly AI limit stopped the retry) or AI.credit (no credit for the retry). That call is still metered and nothing is saved: try again.`;

export const aiBlockMessage = (ruleId: string): string | null =>
  Object.values(AI_BLOCKS).find((b) => b.id === ruleId)?.message ?? null;

/**
 * The block for a stop_reason that did not end the text properly, or null. Only "end_turn" and "stop_sequence" are a finished
 * answer. A reason that is not there at all (a test double) is not judged here: extractFinal still has to find one tag.
 */
export function stopBlock(stopReason: string | null | undefined): AiBlock | null {
  if (stopReason == null || stopReason === "end_turn" || stopReason === "stop_sequence") return null;
  if (stopReason === "max_tokens") return AI_BLOCKS.outOfRoom;
  if (stopReason === "refusal") return AI_BLOCKS.declined;
  return AI_BLOCKS.stopped;
}

const TAG = /<final>([\s\S]*?)<\/final>/gi;

/** The text to use from a raw model answer, or why it cannot be used. */
export function extractFinal(raw: string): { text: string } | { reject: string } {
  const found = [...raw.matchAll(TAG)];
  if (found.length > 1) return { reject: "several drafts" };
  if (found.length === 1) {
    const inner = found[0]![1]!.trim();
    return inner ? { text: inner } : { reject: "empty" };
  }
  return { reject: /<\/?final>/i.test(raw) ? "unclosed tag" : "no tag" };
}

/** FX14: notes the model wrote about its choices, kept apart from the draft. At most this many, each at most this long. */
export const NOTES_MAX = 5;
export const NOTE_CHARS = 240;
const NOTES_TAG = /<notes>([\s\S]*?)<\/notes>/gi;

/**
 * The "why this draft" notes of a raw model answer: the lines of the last <notes> block that sits OUTSIDE every <final> tag.
 * A <notes> tag inside <final> is not read here: it stays in the draft text, where `reasoningLeak` blocks it (AI.notes).
 * No notes block means no notes, never an error: the draft stands on its own.
 */
export function extractNotes(raw: string): string[] {
  const outside = raw.replace(TAG, " ");
  const found = [...outside.matchAll(NOTES_TAG)];
  if (found.length === 0) return [];
  return found[found.length - 1]![1]!
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*\u2022]|\d+[.)])\s*/, "").trim())
    .filter((l) => l !== "")
    .slice(0, NOTES_MAX)
    .map((l) => Array.from(l).slice(0, NOTE_CHARS).join(""));
}

const MARKERS: [RegExp, string][] = [
  [/(^|[\n.]\s*)(wait|hmm+|okay,? so)\b[,.:;!…-]/i, "self-talk"],
  [/\bthe review(er)? (is|has|gave|says|said|wrote|didn'?t)\b[^\n]*\?/i, "question about the review"],
  [/(^|\n)\s*(write|draft) (the |a )?(reply|response|post|description|text)\b/i, "instruction to itself"],
  [/\brules?:/i, "rule check"],
  [/\((\d+,\s*)?(none used|fine|ok|okay|good|checks? out|within (the )?limit)\)/i, "rule check"],
  [/\b(australian|british|american|us|uk) spelling\b/i, "rule check"],
  [/\b(banned|forbidden) (word|phrase)s?\b/i, "rule check"],
  [/\bem[- ]dash(es)?\b/i, "rule check"],
  [/\bexclamation marks?\b/i, "rule check"],
  [/\bsystem prompt\b/i, "rule check"],
  [/\b\d+\s*(-|to)\s*\d+ sentences\b/i, "rule check"],
  [/<\/?(thinking|think|reasoning|scratchpad|analysis|draft|final|notes)\b/i, "tag"],
];

const BULLET = /^[ \t]*[-*\u2022][ \t]+\S/;
const NOTES_HEADING = /(^|\n)[ \t]*(notes?|why this draft|why)[ \t]*:/i;
const squash = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Why this text must not be saved as a draft (the model's reasoning, rule checks or notes), or null when it looks like one
 * finished text. Several alternative drafts are caught by extractFinal (exactly one <final> tag), not here.
 */
export function reasoningLeak(text: string, notesAsked: false | { signOff?: string } = false): string | null {
  for (const [re, why] of MARKERS) if (re.test(text)) return why;
  // FX14: when notes are asked for, a note written into the draft without tags looks like a bullet line or a "Notes:" heading.
  // Two or more bullet lines, or a heading, is a notes list; one stray "- " line is not. A final line equal to the client's own
  // sign-off (which may itself start with "- ") is not a note either.
  if (notesAsked) {
    if (NOTES_HEADING.test(text)) return "notes heading";
    const lines = text.split("\n");
    const sign = notesAsked.signOff ? squash(notesAsked.signOff) : "";
    const last = lines.length - 1;
    const bullets = lines.filter((l, i) => BULLET.test(l) && !(sign !== "" && i === last && squash(l) === sign)).length;
    if (bullets >= 2) return "bullet line";
  }
  return null;
}
