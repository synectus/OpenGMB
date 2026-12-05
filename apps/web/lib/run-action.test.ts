import { afterEach, describe, expect, it, vi } from "vitest";
import { setErrorForwarder, type ErrorInfo } from "@opengmb/core";

// runAction turns a failure into a normal response and reports it itself. These tests run it for real, with a session lookup that
// throws BEFORE executeAction (the path where the executor never annotated the error) and a database whose lookup never answers.
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ referer: "https://app.example.com/settings/webhooks?tab=a" }) }));
vi.mock("./auth", () => ({
  getAuth: () => ({ api: { getSession: async () => { throw new Error("session store down"); } } }),
  getDb: () => ({ transaction: () => new Promise(() => {}) }), // a database that never answers
  sessionActor: async () => { throw new Error("unreachable"); },
}));

afterEach(() => setErrorForwarder(null));

async function failWith(name: string, input: unknown) {
  const { runAction } = await import("./run-action");
  const seen: ErrorInfo[] = [];
  setErrorForwarder((_s, i) => void seen.push(i));
  vi.spyOn(console, "error").mockImplementation(() => {});
  const t0 = performance.now();
  const result = await runAction(name, input);
  const waited = performance.now() - t0;
  await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5000 });
  return { result, waited, info: seen[0]! };
}

describe("runAction failure reports", () => {
  it("a failure before executeAction still applies the secret-input rules: webhook target host only, secret actions no input", async () => {
    const hook = await failWith("webhooks.subscribe", { url: "https://n8n.acme.com/webhook/3f2b8c1e-5a4d-4c6e-9b1a-0d2e7f8a9b10" });
    expect(JSON.stringify(hook.info.input)).toBe('{"url":"https://n8n.acme.com/<redacted>"}');
    expect(hook.info.url).toBe("https://app.example.com/settings/webhooks?tab=a");
    const secret = await failWith("integrations.set", { key: "RESEND_API_KEY", value: "re_PRIVATEvalue0123456789" });
    expect(secret.info.input).toBeUndefined();
    expect(JSON.stringify(secret.info)).not.toContain("PRIVATEvalue");
  });
  it("an ordinary action's input is reported (scrubbing happens when the event is built)", async () => {
    const r = await failWith("reviews.reply", { text: "Thanks Jane" });
    expect(r.info.input).toEqual({ text: "Thanks Jane" });
    expect(r.info.action).toBe("reviews.reply");
  });
  it("the person's response does not wait for the lookups (the database never answers; the response returns at once, the report follows after the 2 s cap)", async () => {
    const r = await failWith("reviews.reply", { locationId: "3f2b8c1e-5a4d-4c6e-9b1a-0d2e7f8a9b10" }); // names a location, so the lookup really runs against the database that never answers
    expect(r.result).toEqual({ ok: false, error: { code: "INTERNAL", message: "Internal error" } });
    expect(r.waited).toBeLessThan(500);
    expect(r.info.orgName).toBeUndefined(); // the lookup gave up at its cap; the report went out with the fields it had
  }, 10000);

  it("onRequestError does not await its session and name lookups (source guard: it needs a Next request to run for real)", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../instrumentation.ts", import.meta.url), "utf8");
    expect(src).toMatch(/void \(async \(\) => \{[\s\S]*await recordError\(getDb\(\), "web"[\s\S]*\}\)\(\)\.catch/);
    expect(src.slice(0, src.indexOf("void (async () => {"))).not.toMatch(/await (?:recordError|getAuth|enrichErrorInfo)/); // nothing awaited before the detached block
  });
});
