import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { liveAiTransport } from "../../ai-visibility/transport";
import { liveProfileTransport } from "../../competitors/profiles";
import { liveDfsCenter, livePlacesCenter } from "../../locations/center";
import { livePlacesTransport } from "../../places/client";
import { liveKeywordTransport } from "../../seo/keywords/transport";
import * as providerFailures from "../../monitoring/provider-failures";
import { liveDataForSeoTransport } from "./live-dataforseo";
import { platformDataForSeoCredentials } from "./source";

// OBS1: every DataForSEO and Places call site counts its failures, with the right payer, and never passes a URL, a key or a body.
const spy = vi.spyOn(providerFailures, "reportProviderFailure").mockImplementation(() => {});
const SECRET = "dfs-secret-password-CANARY";
beforeEach(() => {
  spy.mockClear();
  vi.stubEnv("DATAFORSEO_LOGIN", "login@example.test");
  vi.stubEnv("DATAFORSEO_PASSWORD", SECRET);
  vi.stubEnv("GOOGLE_PLACES_SERVER_KEY", "places-key-CANARY");
});
afterEach(() => vi.unstubAllEnvs());

const answer = (status: number, body: unknown = {}) => vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
const down = () => vi.fn(async () => Promise.reject(new TypeError("fetch failed"))) as unknown as typeof fetch;
const ownKey = (async () => ({ login: "own@example.test", password: "own-pw" })) as unknown as typeof platformDataForSeoCredentials;
const noSecretsReported = () => expect(JSON.stringify(spy.mock.calls)).not.toMatch(/CANARY|http|example\.test|own-pw/);
const asked = (engine = "chatgpt" as const) => ({ engine, prompt: "p", ctx: { locationCode: 2840, countryIso: "US", languageCode: "en" } as never });

// Each transport, called once with a fetch that answers `fetch`. They all reject or resolve; the report is what matters.
type Case = { op: string; run: (f: typeof fetch, creds?: typeof platformDataForSeoCredentials) => Promise<unknown>; byo: boolean };
const cases: Case[] = [
  { op: "maps_serp", byo: true, run: (f, c) => liveDataForSeoTransport({ baseUrl: "https://dfs.test", credentials: c ?? platformDataForSeoCredentials, fetch: f }).taskPost([] as never) },
  { op: "user_data", byo: true, run: (f, c) => liveDataForSeoTransport({ baseUrl: "https://dfs.test", credentials: c ?? platformDataForSeoCredentials, fetch: f }).checkCredentials!() },
  { op: "ai_visibility", byo: false, run: (f) => liveAiTransport({ fetch: f }).ask(asked().engine, asked().prompt, asked().ctx) },
  { op: "keywords", byo: true, run: (f, c) => liveKeywordTransport({ fetch: f, credentials: c }).labs("suggestions", { seed: "s", locationCode: 2840, languageCode: "en", limit: 5 }) },
  { op: "competitor_profiles", byo: true, run: (f, c) => liveProfileTransport({ fetch: f, credentials: c }).post("info", ["pid"], 2840) },
  { op: "location_center", byo: true, run: (f, c) => liveDfsCenter({ fetch: f, credentials: c })("pid", 2840) },
];

describe.each(cases)("DataForSEO $op", ({ op, run, byo }) => {
  it("HTTP 401 on our key: platform, auth", async () => {
    await run(answer(401)).catch(() => {});
    expect(spy).toHaveBeenCalledWith({ provider: "dataforseo", operation: op, status: 401, payer: "platform", kind: "auth" });
    noSecretsReported();
  });

  it("HTTP 200 with body code 40210 reports billing and the real code", async () => {
    await run(answer(200, { status_code: 40210, status_message: SECRET })).catch(() => {});
    expect(spy).toHaveBeenCalledWith({ provider: "dataforseo", operation: op, status: 40210, payer: "platform", kind: "billing" });
    noSecretsReported();
  });

  it("no answer: status 0, network", async () => {
    await run(down()).catch(() => {});
    expect(spy).toHaveBeenCalledWith({ provider: "dataforseo", operation: op, status: 0, payer: "platform", kind: "network" });
  });

  it("status_code 20000 reports nothing", async () => {
    await run(answer(200, { status_code: 20000, tasks: [{ status_code: 20000, result: [] }] })).catch(() => {});
    expect(spy).not.toHaveBeenCalled();
  });

  (byo ? it : it.skip)("the same 401 on an organization's own key is the customer's", async () => {
    await run(answer(401), ownKey).catch(() => {});
    expect(spy).toHaveBeenCalledWith({ provider: "dataforseo", operation: op, status: 401, payer: "customer", kind: "auth" });
    noSecretsReported();
  });
});

describe("Google Places (our key)", () => {
  const key = async () => "places-key-CANARY";
  it("a 403 on a text search reports places_search", async () => {
    await livePlacesTransport({ key, fetch: answer(403, { error: { status: "PERMISSION_DENIED", message: "places-key-CANARY" } }) }).searchText({ textQuery: "q", maxResultCount: 1 } as never).catch(() => {});
    expect(spy).toHaveBeenCalledWith({ provider: "google_places", operation: "places_search", status: 403, payer: "platform" });
    noSecretsReported();
  });
  const info = (status: string, code: number, reason: string) => ({ error: { code, status, message: "places-key-CANARY", details: [{ reason, domain: "googleapis.com" }] } });
  const search = (status: number, body: unknown) =>
    livePlacesTransport({ key, fetch: answer(status, body) }).searchText({ textQuery: "q", maxResultCount: 1 } as never).catch(() => {});
  // Reasons and statuses from Google's docs (see google/error-info.ts): our key or project is broken -> alert kinds; ordinary bad request -> none.
  it.each([
    [400, "INVALID_ARGUMENT", "API_KEY_INVALID", "auth"],
    [403, "PERMISSION_DENIED", "SERVICE_DISABLED", "auth"],
    [403, "PERMISSION_DENIED", "BILLING_DISABLED", "billing"],
  ] as const)("HTTP %i %s with reason %s is our %s problem", async (code, status, reason, kind) => {
    await search(code, info(status, code, reason));
    expect(spy).toHaveBeenCalledWith({ provider: "google_places", operation: "places_search", status: code, payer: "platform", kind });
    noSecretsReported();
  });
  it("an ordinary 400 INVALID_ARGUMENT (bad request, no project-level reason) does not alert", async () => {
    await search(400, info("INVALID_ARGUMENT", 400, "FIELD_MASK_INVALID"));
    expect(spy).toHaveBeenCalledWith({ provider: "google_places", operation: "places_search", status: 400, payer: "platform" });
    noSecretsReported();
  });
  it("a 400 with no details at all counts as other", async () => {
    await search(400, { error: { status: "INVALID_ARGUMENT", message: "places-key-CANARY" } });
    expect(spy.mock.calls[0]![0]).not.toHaveProperty("kind");
  });
  it("a 403 on place details in the centre lookup reports places_details; a 404 reports nothing", async () => {
    await livePlacesCenter({ key, fetch: answer(403) })({ placeId: "p", query: "q" });
    expect(spy).toHaveBeenCalledWith({ provider: "google_places", operation: "places_details", status: 403, payer: "platform" });
    spy.mockClear();
    await livePlacesCenter({ key, fetch: answer(404) })({ placeId: "p", query: "q" });
    expect(spy).not.toHaveBeenCalled();
  });
});
