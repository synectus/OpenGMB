import { effectiveCapMicroUsd } from "../limits/ai-cap";
import { z } from "zod";
import { aiUsage, type Tx } from "@opengmb/db";
import { assertCredit, CreditExhaustedError, debit, withMarkupMicro } from "../billing";
import { AccessError, type Actor } from "../actor";
import { AI_DEFAULTS } from "../config/ai-models";
import { CoreError } from "../errors";
import { runGuardrails, type GuardrailContext } from "../guardrails";
import type { ActionAuditEntry } from "../registry";
import { AiProviderError, aiEnvFresh, AI_NOT_SET_UP, getAiModel } from "./model";
import { assertAiEnabled } from "./switch";
import { costMicroUsd, estimateMaxCostMicroUsd } from "./money";
import { AI_BLOCKS, extractFinal, extractNotes, reasoningLeak, stopBlock, type AiBlock } from "./clean-output";
import { cleanEmDashes } from "./style";
import {
  lockAiBudget,
  platformSpentMicroUsd,
  workspaceCapMicroUsd,
  workspaceSpentMicroUsd,
} from "./usage";
import type { DraftPurpose } from "./voice";

export const draftOut = z.object({
  status: z.enum(["ok", "blocked"]),
  /** The draft. Null when the guardrails blocked it: a blocked text is never handed back. */
  draft: z.string().nullable(),
  blockedRuleIds: z.array(z.string()),
  warningRuleIds: z.array(z.string()),
  model: z.string(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  costMicroUsd: z.number().int(),
});
export type DraftResult = z.infer<typeof draftOut>;

/** FX14: the draft actions that explain themselves. The notes are for the person reading the draft: never saved, never posted. */
export const draftWithNotesOut = draftOut.extend({
  /** 2 to 5 short notes on the choices behind the draft (what it used, kept or left out on purpose). Empty when blocked. */
  notes: z.array(z.string()),
});

export type DraftRun = {
  workspaceId: string;
  purpose: DraftPurpose;
  system: string;
  user: string;
  /** Length of the source text, for the audit row (the text itself is never logged). */
  sourceChars: number;
  /** The guardrail context for the finished text. Reply drafts use the one the reply flow will use. */
  buildContext(text: string): Promise<GuardrailContext>;
  /** Runs after the em dash clean-up and before the guardrails (healthcare: add the fixed privacy line). */
  finalize?(text: string): string;
  /**
   * A hard length limit in characters (code points). Over it, the model is asked once more with a stricter
   * instruction; still over, the text is cut at a sentence boundary. Text over the limit is never returned.
   */
  maxChars?: number;
  /** FX14: the prompt asks for notes after the draft. They are read from a <notes> tag outside <final> and returned as `notes`. */
  notes?: boolean;
  /** The client's own sign-off: a last line equal to it is never read as a note. */
  signOff?: string;
  /** The note that replaces the model's notes when the text had to be cut to fit (in the draft's language). */
  truncationNote?: string;
  /** ON2: the platform pays this call: no credit check and no debit. Usage is still metered and capped. */
  waiveCharge?: boolean;
};

export type DraftRunResult = DraftResult & {
  /** The model's notes on this draft; empty unless `notes` was asked for and the draft is ok. */
  notes: string[];
  /** Model calls made: 2 when the first answer was over `maxChars`. */
  attempts: number;
  /** The text was cut to fit `maxChars` after the retry. */
  truncated: boolean;
};

const chars = (s: string) => Array.from(s).length;

/**
 * Cut `text` to at most `max` characters, at the last sentence end that fits; failing that at the last
 * word; failing that hard. Never returns more than `max`.
 */
export function truncateToLimit(text: string, max: number): string {
  if (chars(text) <= max) return text;
  const head = Array.from(text).slice(0, max).join("");
  const sentence = /^[\s\S]*[.!?](?=\s|$)/.exec(head);
  if (sentence && chars(sentence[0]) >= max * 0.3) return sentence[0].trim();
  const word = head.replace(/\s+\S*$/, "").trimEnd();
  return word.length > 0 ? word : head.trimEnd();
}

/** Why a length retry could not run, as a block. Rethrows what is not a budget, credit or provider failure. */
export function retryFailure(e: unknown): AiBlock {
  if (e instanceof AccessError && e.message.startsWith("AI_BUDGET_EXCEEDED")) return AI_BLOCKS.budget;
  if (e instanceof CreditExhaustedError) return AI_BLOCKS.credit;
  if (e instanceof AiProviderError) {
    console.error(`[ai] length retry failed: provider status ${e.status}`); // status only: never the message
    return AI_BLOCKS.stopped;
  }
  throw e;
}

/**
 * One metered, capped, guardrail-checked, audited model call. The cap check and the usage row happen
 * under the platform budget lock, so a bulk run (many calls in one transaction) stays sequential.
 * Throws AccessError FORBIDDEN "AI_BUDGET_EXCEEDED: ..." before the model is called when a cap would be
 * passed. Prompts and drafts are never logged or audited: ids, lengths, model and cost only.
 */
export async function runDraft(
  { tx, actor, audit }: { tx: Tx; actor: Actor; audit(entry: ActionAuditEntry): Promise<void> },
  p: DraftRun,
): Promise<DraftRunResult> {
  const env = await aiEnvFresh();
  const model = getAiModel(env);
  if (!model) throw new CoreError("NOT_CONFIGURED", AI_NOT_SET_UP);
  await assertAiEnabled(tx, actor.orgId);
  const modelId = AI_DEFAULTS.model;

  // One call at a time platform-wide while the caps are checked and the usage rows are written.
  await lockAiBudget(tx);

  /** One capped, metered model call. The cap is checked again before a retry. */
  async function callOnce(system: string) {
    const now = new Date();
    const worst = estimateMaxCostMicroUsd(
      modelId,
      system.length + p.user.length,
      AI_DEFAULTS.maxOutputTokens,
    );
    if ((await platformSpentMicroUsd(tx, now)) + worst > (await effectiveCapMicroUsd(tx, env))) {
      throw new AccessError("FORBIDDEN", "AI_BUDGET_EXCEEDED: the platform's monthly AI limit is reached", { reason: "ai_budget_exceeded" });
    }
    const clientCap = await workspaceCapMicroUsd(tx, p.workspaceId);
    if (
      clientCap !== null &&
      (await workspaceSpentMicroUsd(tx, p.workspaceId, now)) + worst > clientCap
    ) {
      throw new AccessError("FORBIDDEN", "AI_BUDGET_EXCEEDED: this client's monthly AI limit is reached", { reason: "ai_budget_exceeded" });
    }
    // Hosted billing: the account must cover the worst case plus markup. Lock order: platform budget (held), then this org.
    // ON2: the one free first draft is paid by the platform, never by the user's credit.
    if (!p.waiveCharge) await assertCredit(tx, actor.orgId, withMarkupMicro(worst), now, env);
    const res = await model!({
      model: modelId,
      system,
      user: p.user,
      maxTokens: AI_DEFAULTS.maxOutputTokens,
    });
    // Metered the moment the model answers, so a blocked draft is still counted.
    const cost = costMicroUsd(modelId, res.inputTokens, res.outputTokens);
    const [usage] = await tx
      .insert(aiUsage)
      .values({
        orgId: actor.orgId,
        workspaceId: p.workspaceId,
        userId: actor.userId,
        action: "ai.draftText",
        purpose: p.purpose,
        model: modelId,
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
        costMicroUsd: cost,
      })
      .returning({ id: aiUsage.id });
    // ai_usage keeps the raw cost (the platform cap reads it); the account is charged cost plus markup, once.
    if (!p.waiveCharge) {
      const charged = await debit(tx, { orgId: actor.orgId, reason: "ai", refId: usage!.id, microUsd: withMarkupMicro(cost), now, env });
      if (charged.shortfallMicro > 0) console.error(`[billing] ai shortfall org=${actor.orgId} usage=${usage!.id} micro=${charged.shortfallMicro}`);
    }
    return { res, cost, usageId: usage!.id };
  }

  /**
   * Only the final text may become a draft: the one tagged text, never the model's notes. A text that is reasoning, several
   * drafts, untagged or cut off, or an answer the model declined, is refused as a "blocked" result, not thrown: the model
   * call is already metered and must stay metered (an exception would roll the usage row back, and the arrival job would
   * retry and pay again).
   */
  const prepare = (res: { text: string; stopReason?: string | null }): { text: string; notes: string[] } | { block: AiBlock } => {
    const stop = stopBlock(res.stopReason);
    if (stop) return { block: stop };
    const got = extractFinal(res.text);
    if ("reject" in got || reasoningLeak(got.text, p.notes ? { signOff: p.signOff ?? "" } : false)) return { block: AI_BLOCKS.notes };
    const cleaned = cleanEmDashes(got.text);
    // Notes are read from outside the <final> tag only, so a note written INTO the draft is still caught above.
    const notes = p.notes ? extractNotes(res.text).map(cleanEmDashes).filter((n) => n !== "") : [];
    return { text: p.finalize ? p.finalize(cleaned) : cleaned, notes };
  };

  const first = await callOnce(p.system);
  let res = first.res;
  let cost = first.cost;
  let usageId = first.usageId;
  let inputTokens = res.inputTokens;
  let outputTokens = res.outputTokens;
  let attempts = 1;
  let truncated = false;
  let prepared = prepare(res);
  if (p.maxChars !== undefined && "text" in prepared && chars(prepared.text) > p.maxChars) {
    const target = Math.floor(p.maxChars * 0.8);
    // The first call is already metered in this transaction. If the retry cannot run (a cap, no credit, the provider is
    // down), the error must not escape: it would roll that usage row back and the call would be free. The first answer was
    // too long and is not used, so the result is blocked, with the reason (budget, credit or provider). Anything else is a
    // bug or a broken transaction and is thrown.
    let second: Awaited<ReturnType<typeof callOnce>> | null = null;
    try {
      second = await callOnce(
        `${p.system}\nYour last answer was ${chars(prepared.text)} characters. The hard limit is ${p.maxChars}. This replaces any earlier length target: write a shorter text of at most ${target} characters.`,
      );
    } catch (e) {
      prepared = { block: retryFailure(e) };
    }
    if (second) {
      attempts = 2;
      res = second.res;
      cost += second.cost;
      usageId = second.usageId;
      inputTokens += res.inputTokens;
      outputTokens += res.outputTokens;
      prepared = prepare(res);
      if ("text" in prepared && chars(prepared.text) > p.maxChars) {
        // The notes were written for the longer text: drop them and say why the text is shorter.
        prepared = { text: truncateToLimit(prepared.text, p.maxChars), notes: p.notes ? [p.truncationNote ?? `Shortened to fit the ${p.maxChars} character limit.`] : [] };
        truncated = true;
      }
    }
  }

  // The text above was cleaned first, so what the guardrails check is exactly what a person would get.
  const text = "text" in prepared ? prepared.text : "";
  const result = "text" in prepared ? runGuardrails(await p.buildContext(text)) : null;
  const blockedRuleIds =
    "block" in prepared
      ? [prepared.block.id]
      : [...new Set(result!.violations.filter((v) => v.severity === "block").map((v) => v.ruleId))];
  const warningRuleIds = result
    ? [...new Set(result.violations.filter((v) => v.severity === "warn").map((v) => v.ruleId))]
    : [];
  const ok = result ? result.ok : false;
  const status = ok ? ("ok" as const) : ("blocked" as const);

  await audit({
    action: "ai.draft",
    entityType: "ai_usage",
    entityId: usageId,
    after: {
      workspaceId: p.workspaceId,
      purpose: p.purpose,
      model: modelId,
      sourceChars: p.sourceChars,
      draftChars: text.length,
      inputTokens,
      outputTokens,
      costMicroUsd: cost,
      attempts,
      truncated,
      status,
      blockedRuleIds,
      warningRuleIds,
    },
  });

  return {
    status,
    draft: ok ? text : null,
    notes: ok && "notes" in prepared ? prepared.notes : [],
    blockedRuleIds,
    warningRuleIds,
    model: modelId,
    inputTokens,
    outputTokens,
    costMicroUsd: cost,
    attempts,
    truncated,
  };
}
