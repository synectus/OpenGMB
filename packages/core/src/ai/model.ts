import { AI_DEFAULTS, type AiModelId } from "../config/ai-models";
import { CoreError } from "../errors";
import { getIntegrationReloaded, integrationEnv } from "../integrations";
import { classifyStatus, reportProviderFailure, type FailureKind } from "../monitoring/provider-failures";

export type AiRequest = {
  model: AiModelId;
  system: string;
  user: string;
  maxTokens: number;
};
export type AiResponse = {
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** The API's stop_reason ("end_turn", "max_tokens", ...). A text that stopped at "max_tokens" is cut off. */
  stopReason?: string | null;
};
export type AiModel = (req: AiRequest) => Promise<AiResponse>;

export const AI_NOT_SET_UP = "AI is not set up on this server";

type Env = Record<string, string | undefined>;
let override: { model?: AiModel; env?: Env } = {};
/** Tests only: a fake model and/or an injected env (cap, key). Pass {} to restore. */
export function setAiTestOverrides(o: { model?: AiModel; env?: Env }): void {
  override = o;
}
/** The env the AI code reads: injected in tests, otherwise process.env with in-app integration keys filled in. */
export function aiEnv(): Env {
  return override.env ?? integrationEnv();
}

/** The least time between two forced reloads of the integrations cache by one process (FX5). */
const KEY_RELOAD_EVERY_MS = 5_000;
let lastKeyReloadAt = 0;

/**
 * aiEnv() for code that can wait. The in-app key (Settings > Integrations) lives in a cache that other processes refresh
 * only every minute, so when no key is visible the cache is reloaded before anyone is told AI is not set up. At most once
 * per 5 s per process: a server without a key must not hit the database on every call (FX5).
 */
export async function aiEnvFresh(): Promise<Env> {
  if (override.env) return override.env;
  if (!integrationEnv().ANTHROPIC_API_KEY?.trim() && Date.now() - lastKeyReloadAt >= KEY_RELOAD_EVERY_MS) {
    lastKeyReloadAt = Date.now();
    await getIntegrationReloaded("ANTHROPIC_API_KEY");
  }
  return integrationEnv();
}

/**
 * The model to call, or null when this server has no key. Never logs or returns the key; prompts and
 * outputs are never logged or placed in error messages.
 */
export function getAiModel(env: Env = aiEnv()): AiModel | null {
  if (override.model) return override.model;
  const key = env.ANTHROPIC_API_KEY?.trim();
  if (!key) return mockModelAllowed(env) ? mockModel : null;
  return (req) => callAnthropic(key, req);
}

/**
 * ON2, e2e only: canned text for the first-draft click. Needs AI_API_MODE=mock AND the Google mock, and never
 * outside a non-production NODE_ENV. Production runs live Google, so this can never be active there.
 */
function mockModelAllowed(env: Env): boolean {
  return env.AI_API_MODE === "mock" && env.GOOGLE_BUSINESS_API_MODE === "mock" && env.NODE_ENV !== "production";
}
// Answers the way the prompt asks (the finished text inside one <final> tag, a finished turn), or runDraft would refuse it.
const mockModel: AiModel = async () => ({
  text: "<final>Thank you for your review. We are glad you visited and hope to see you again.</final>",
  inputTokens: 100,
  outputTokens: 30,
  stopReason: "end_turn",
});

export function aiIsOn(env: Env = aiEnv()): boolean {
  return Boolean(env.ANTHROPIC_API_KEY?.trim());
}

/** The AI provider refused or could not be reached. `status` is the HTTP status (0 = no answer); read it, never the message. */
export class AiProviderError extends CoreError {
  constructor(
    message: string,
    readonly status: number,
    /** Our reading of the failure (documented error type first, then the HTTP status). */
    readonly kind: FailureKind = classifyStatus(status),
  ) {
    super("CONFLICT", message, { reason: "ai_provider_error", resource: "ai_provider" });
  }
}

/**
 * Anthropic error types that say whose problem it is, from https://platform.claude.com/docs/en/api/errors :
 * "401 - authentication_error: There's an issue with your API key", "402 - billing_error: There's an issue with your billing or
 * payment information", "403 - permission_error: Your API key does not have permission to use the specified resource".
 * "400 - invalid_request_error" is an ordinary bad request (it is also used for a spend limit you set, which cannot be told apart
 * by type, so it is not alerted) and "429 - rate_limit_error" is a rate limit: both stay unalerted.
 */
const ANTHROPIC_TYPE_KIND: Record<string, FailureKind> = {
  authentication_error: "auth",
  permission_error: "auth",
  billing_error: "billing",
};
const ANTHROPIC_TYPES = new Set(["invalid_request_error", "not_found_error", "conflict_error", "request_too_large", "rate_limit_error", "api_error", "timeout_error", "overloaded_error", ...Object.keys(ANTHROPIC_TYPE_KIND)]);

/** The documented `error.type` of a failed response, or null. Reads that one field and only returns it when it is a documented type: never message text. */
export async function anthropicErrorType(res: Response): Promise<string | null> {
  const json = (await res.json().catch(() => null)) as { error?: { type?: unknown } } | null;
  const t = json?.error?.type;
  return typeof t === "string" && ANTHROPIC_TYPES.has(t) ? t : null;
}

/** Counts the failure (OBS1) and returns the error to throw. Only the status and the documented error type are used, never the body text. */
export function anthropicFailure(operation: "messages" | "messages_chat", status: number, errorType: string | null = null): AiProviderError {
  const typed = errorType ? ANTHROPIC_TYPE_KIND[errorType] : undefined;
  reportProviderFailure({ provider: "anthropic", operation, status, payer: "platform", ...(typed ? { kind: typed } : {}) });
  return new AiProviderError(
    status === 0 ? "The AI service could not be reached. Try again." : `The AI service answered with an error (HTTP ${status}).`,
    status,
    typed ?? classifyStatus(status),
  );
}

/** Anthropic Messages API over fetch. Errors carry the HTTP status only, never the body. */
async function callAnthropic(key: string, req: AiRequest): Promise<AiResponse> {
  let res: Response;
  try {
    res = await fetch(AI_DEFAULTS.apiUrl, {
      method: "POST",
      headers: {
        "x-api-key": key,
        "anthropic-version": AI_DEFAULTS.anthropicVersion,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: req.model,
        max_tokens: req.maxTokens,
        system: req.system,
        messages: [{ role: "user", content: req.user }],
        output_config: { effort: "low" },
      }),
      signal: AbortSignal.timeout(AI_DEFAULTS.requestTimeoutMs),
    });
  } catch {
    throw anthropicFailure("messages", 0);
  }
  if (!res.ok) {
    throw anthropicFailure("messages", res.status, await anthropicErrorType(res));
  }
  const body = (await res.json()) as {
    content?: { type: string; text?: string }[];
    stop_reason?: string | null;
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const inputTokens = body.usage?.input_tokens ?? 0;
  const outputTokens = body.usage?.output_tokens ?? 0;
  // Messages API: "content" is a list of typed blocks; only "text" blocks are the answer. "thinking" (and any other type) is
  // never part of it. A refusal has no text: it is metered, then runDraft blocks it by its stop_reason (AI.declined).
  // Several text blocks are joined with a blank line, never run together, so extractFinal / reasoningLeak can see them.
  const text = (body.content ?? [])
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("\n\n")
    .trim();
  return { text, inputTokens, outputTokens, stopReason: body.stop_reason ?? null };
}
