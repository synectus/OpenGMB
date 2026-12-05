import { afterEach, describe, expect, it, vi } from "vitest";
import * as providerFailures from "../monitoring/provider-failures";
import { generateImage, searchStock, setImageProviderOverrides } from "./providers";

// OBS1: provider failures are counted; the report never carries the request URL (Pixabay's key is in its query string).
const spy = vi.spyOn(providerFailures, "reportProviderFailure").mockImplementation(() => {});
const KEY = "pixabay-key-CANARY";
const env = { PIXABAY_API_KEY: KEY, OPENAI_API_KEY: "openai-key-CANARY" };
afterEach(() => {
  setImageProviderOverrides({});
  spy.mockClear();
});
const answer = (status: number) => vi.fn(async () => new Response("{}", { status })) as unknown as typeof fetch;
const noKeyOrUrl = () => expect(JSON.stringify(spy.mock.calls)).not.toMatch(/CANARY|http|key=/);

describe("Pixabay", () => {
  it("a 403 reports pixabay/search, with no url or key", async () => {
    setImageProviderOverrides({ fetch: answer(403), env });
    await searchStock("fruit", 1).catch(() => {});
    expect(spy).toHaveBeenCalledWith({ provider: "pixabay", operation: "search", status: 403, payer: "platform" });
    noKeyOrUrl();
  });
  // https://pixabay.com/api/docs/ documents only 429 ("API rate limit exceeded"); an invalid key has no documented status.
  it.each([
    [429, "rate_limit"],
    [400, "other"],
    [401, "auth"],
    [403, "auth"],
    [500, "server"],
  ] as const)("a %i is counted as %s, and only auth would alert", async (status, kind) => {
    setImageProviderOverrides({ fetch: answer(status), env });
    await searchStock(`fruit-${status}`, 1).catch(() => {});
    expect(spy).toHaveBeenCalledTimes(1);
    expect(providerFailures.classifyStatus(spy.mock.calls[0]![0].status)).toBe(kind);
    expect(spy.mock.calls[0]![0].kind).toBeUndefined(); // no body text is read, so the status alone decides
    noKeyOrUrl();
  });
  it("no answer reports status 0", async () => {
    setImageProviderOverrides({ fetch: vi.fn(async () => Promise.reject(new Error(`down ${KEY}`))) as unknown as typeof fetch, env });
    await searchStock("fruit2", 1).catch(() => {});
    expect(spy).toHaveBeenCalledWith({ provider: "pixabay", operation: "search", status: 0, payer: "platform" });
    noKeyOrUrl();
  });
  it("a success reports nothing", async () => {
    setImageProviderOverrides({ fetch: vi.fn(async () => Response.json({ hits: [], totalHits: 0 })) as unknown as typeof fetch, env });
    await searchStock("fruit3", 1);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("OpenAI images", () => {
  it("a 401 reports openai_images/generate", async () => {
    setImageProviderOverrides({ fetch: answer(401), env });
    await generateImage("a bowl").catch(() => {});
    expect(spy).toHaveBeenCalledWith({ provider: "openai_images", operation: "generate", status: 401, payer: "platform" });
    noKeyOrUrl();
  });
  it("a 400 (the description was refused) reports nothing", async () => {
    setImageProviderOverrides({ fetch: answer(400), env });
    await expect(generateImage("a bowl")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(spy).not.toHaveBeenCalled();
  });
  it("no answer reports status 0", async () => {
    setImageProviderOverrides({ fetch: vi.fn(async () => Promise.reject(new Error("down"))) as unknown as typeof fetch, env });
    await generateImage("a bowl").catch(() => {});
    expect(spy).toHaveBeenCalledWith({ provider: "openai_images", operation: "generate", status: 0, payer: "platform" });
  });
});
