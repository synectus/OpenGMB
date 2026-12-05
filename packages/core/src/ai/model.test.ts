import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreError } from "../errors";
import * as providerFailures from "../monitoring/provider-failures";
import * as integrations from "../integrations";
import { AiProviderError, aiEnvFresh, aiIsOn, getAiModel, setAiTestOverrides } from "./model";
import { getAssistantModel } from "./assistant-model";
import { AI_DEFAULTS } from "../config/ai-models";

afterEach(() => setAiTestOverrides({}));
const REQ = { model: "m", system: "s", user: "u", maxTokens: 100 } as never;

describe("AI_API_MODE=mock (e2e only)", () => {
  it("answers fixed text with small token counts when both mock flags are set outside production", async () => {
    const m = getAiModel({ AI_API_MODE: "mock", GOOGLE_BUSINESS_API_MODE: "mock", NODE_ENV: "development" });
    expect(m).not.toBeNull();
    const r = await m!(REQ);
    expect(r.text).toBe("<final>Thank you for your review. We are glad you visited and hope to see you again.</final>");
    expect(r.stopReason).toBe("end_turn");
    expect(r.inputTokens).toBeGreaterThan(0);
    expect(r.inputTokens).toBeLessThan(5000);
    expect(r.outputTokens).toBeGreaterThan(0);
  });

  it("is null without the Google mock flag (no key, no mock)", () => {
    expect(getAiModel({ AI_API_MODE: "mock", NODE_ENV: "development" })).toBeNull();
  });

  it("is null in production even when both mock flags are set: production runs live Google, so the mock is unreachable there", () => {
    expect(getAiModel({ AI_API_MODE: "mock", GOOGLE_BUSINESS_API_MODE: "mock", NODE_ENV: "production" })).toBeNull();
  });

  it("canary: a real key still gives a model and no flags give none", () => {
    expect(getAiModel({ ANTHROPIC_API_KEY: "k" })).not.toBeNull();
    expect(getAiModel({})).toBeNull();
  });

  it("aiIsOn ignores the mock, so no other page shows AI buttons in e2e", () => {
    expect(aiIsOn({ AI_API_MODE: "mock", GOOGLE_BUSINESS_API_MODE: "mock", NODE_ENV: "development" })).toBe(false);
  });
});

describe("provider failures are counted (OBS1)", () => {
  const spy = vi.spyOn(providerFailures, "reportProviderFailure");
  afterEach(() => {
    vi.unstubAllGlobals();
    spy.mockClear();
  });

  it("a 401 keeps the CONFLICT error, exposes the status and reports once", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":{"message":"sk-ant-LEAK"}}', { status: 401 })));
    const err = await getAiModel({ ANTHROPIC_API_KEY: "sk-test" })!(REQ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CoreError);
    expect(err).toBeInstanceOf(AiProviderError);
    expect((err as AiProviderError).status).toBe(401);
    expect((err as AiProviderError).code).toBe("CONFLICT");
    expect((err as Error).message).toBe("The AI service answered with an error (HTTP 401).");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ provider: "anthropic", operation: "messages", status: 401, payer: "platform" });
    expect(JSON.stringify(spy.mock.calls)).not.toContain("LEAK");
  });

  it("a network failure reports status 0", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("down"))));
    const err = await getAiModel({ ANTHROPIC_API_KEY: "sk-test" })!(REQ).catch((e: unknown) => e);
    expect((err as AiProviderError).status).toBe(0);
    expect(spy).toHaveBeenCalledWith({ provider: "anthropic", operation: "messages", status: 0, payer: "platform" });
  });

  it("a 200 reports nothing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ content: [{ type: "text", text: "hi" }], usage: {} }), { status: 200 })));
    await getAiModel({ ANTHROPIC_API_KEY: "sk-test" })!(REQ);
    expect(spy).not.toHaveBeenCalled();
  });

  it("the chat call reports with its own operation", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    const err = await getAssistantModel({ ANTHROPIC_API_KEY: "sk-test" })!({ model: "m", system: "s", messages: [], tools: [], maxTokens: 10, timeoutMs: 1000 } as never).catch((e: unknown) => e);
    expect((err as AiProviderError).status).toBe(401);
    expect(spy).toHaveBeenCalledWith({ provider: "anthropic", operation: "messages_chat", status: 401, payer: "platform" });
  });

  // Documented types: https://platform.claude.com/docs/en/api/errors (401 authentication_error, 402 billing_error, 403 permission_error).
  const call = (status: number, body: unknown) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
    return getAiModel({ ANTHROPIC_API_KEY: "sk-test" })!(REQ).then(() => null as never, (e: unknown) => e as AiProviderError);
  };
  const errBody = (type: string) => ({ type: "error", error: { type, message: "sk-ant-LEAK your key" } });

  it.each([
    [401, "authentication_error", "auth"],
    [403, "permission_error", "auth"],
    [402, "billing_error", "billing"],
    [400, "billing_error", "billing"], // classified by the documented type, not only by status
  ] as const)("HTTP %i %s is our %s problem and alerts", async (status, type, kind) => {
    const err = await call(status, errBody(type));
    expect(err.kind).toBe(kind);
    expect(spy).toHaveBeenCalledWith({ provider: "anthropic", operation: "messages", status, payer: "platform", kind });
    expect(JSON.stringify(spy.mock.calls)).not.toContain("LEAK");
  });

  it.each([
    [400, "invalid_request_error", "other"],
    [404, "not_found_error", "other"],
    [429, "rate_limit_error", "rate_limit"],
    [529, "overloaded_error", "server"],
  ] as const)("HTTP %i %s is not an auth or billing failure (no alert)", async (status, type, kind) => {
    const err = await call(status, errBody(type));
    expect(err.kind).toBe(kind);
    expect(spy.mock.calls[0]![0].kind ?? kind).toBe(kind);
    expect(["auth", "billing"]).not.toContain(spy.mock.calls[0]![0].kind);
  });

  it("an unknown error type or a body that is not JSON falls back to the HTTP status and forwards nothing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>sk-ant-LEAK</html>", { status: 401 })));
    const err = (await getAiModel({ ANTHROPIC_API_KEY: "sk-test" })!(REQ).catch((e: unknown) => e)) as AiProviderError;
    expect(err.kind).toBe("auth");
    expect(await call(400, { error: { type: "sk-ant-LEAK" } })).toMatchObject({ kind: "other" });
    expect(JSON.stringify(spy.mock.calls)).not.toContain("LEAK");
  });
});

describe("the request and the answer (FX5)", () => {
  afterEach(() => vi.unstubAllGlobals());
  const REAL = { model: "claude-haiku-5-5", system: "s", user: "u", maxTokens: 100 } as never;

  it("sends no thinking field (adaptive), only effort low, as the effort doc advises", async () => {
    const f = vi.fn(async (_u: string, _i: RequestInit) => new Response(JSON.stringify({ content: [{ type: "text", text: "hi" }], usage: {} }), { status: 200 }));
    vi.stubGlobal("fetch", f);
    for (const model of ["claude-haiku-5-5", "claude-sonnet-5-5"]) {
      f.mockClear();
      await getAiModel({ ANTHROPIC_API_KEY: "sk-test" })!({ ...(REAL as object), model } as never);
      const body = JSON.parse(String(f.mock.calls[0]![1].body));
      expect(body).not.toHaveProperty("thinking");
      expect(body.output_config).toEqual({ effort: "low" });
    }
  });

  it("leaves room for thinking: the draft output ceiling is 3000 tokens", () => {
    expect(AI_DEFAULTS.maxOutputTokens).toBe(3_000);
  });

  it("uses text blocks only, never thinking blocks, and keeps blocks apart", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      content: [{ type: "thinking", thinking: "The reviewer is Will?" }, { type: "text", text: "one" }, { type: "text", text: "two" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 2 },
    }), { status: 200 })));
    const r = await getAiModel({ ANTHROPIC_API_KEY: "sk-test" })!(REAL);
    expect(r.text).toBe("one\n\ntwo");
    expect(r.stopReason).toBe("end_turn");
  });
});

describe("aiEnvFresh reloads the key at most once per 5 s per process (FX5)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("with no key visible, many calls inside 5 s reload once; a later call reloads again", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    const reload = vi.spyOn(integrations, "getIntegrationReloaded").mockResolvedValue(undefined);
    for (let i = 0; i < 10; i++) await aiEnvFresh();
    expect(reload).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2030-01-01T00:00:04Z"));
    await aiEnvFresh();
    expect(reload).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2030-01-01T00:00:06Z"));
    await aiEnvFresh();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("with a key visible it never reloads", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-test");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-02-01T00:00:00Z"));
    const reload = vi.spyOn(integrations, "getIntegrationReloaded").mockResolvedValue(undefined);
    await aiEnvFresh();
    expect(reload).not.toHaveBeenCalled();
  });
});
