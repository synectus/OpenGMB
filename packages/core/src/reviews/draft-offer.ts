import { aiEnv, aiIsOn } from "../ai/model";
import { costMicroUsd } from "../ai/money";
import { billingMode, withMarkupMicro } from "../billing";
import { AI_DEFAULTS } from "../config/ai-models";
import { DRAFT_ON_ARRIVAL } from "../config/draft-on-arrival";

/**
 * OM6: what Reply settings shows beside "Draft replies automatically": whether a draft is charged to the account's AI credit and
 * an estimate of one typical reply draft, cost plus the one resale markup. It is the same estimate the pricing page quotes
 * (config/ai-draft-example.ts, hosted only, reads the same typical token counts). An estimate, not a price.
 */
export function replyDraftOffer(): { aiOn: boolean; charged: boolean; estimateMicroUsd: number } {
  const env = aiEnv();
  const cost = costMicroUsd(AI_DEFAULTS.model, DRAFT_ON_ARRIVAL.typicalInputTokens, DRAFT_ON_ARRIVAL.typicalOutputTokens);
  return { aiOn: aiIsOn(env), charged: billingMode(env) === "hosted", estimateMicroUsd: withMarkupMicro(cost) };
}
