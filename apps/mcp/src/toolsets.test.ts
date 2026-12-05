import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { DIRECTORY_EXCLUDED, actions, approveConnection, createApiToken, directoryActions, oauthAddresses, toolNameFor } from "@opengmb/core";
import { createDb, jwks, memberships, oauthClients, organizations, users, workspaces } from "@opengmb/db";
import { startServer } from "./http";

// SEO3: the tool set a connection chose decides what tools/list shows and what tools/call accepts, over an sgmb_ token and over OAuth.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const addresses = oauthAddresses({ BETTER_AUTH_URL: "https://app.example.test" })!;

let kid: string;
let privateKey: CryptoKey;
beforeAll(async () => {
  const pair = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  kid = randomUUID();
  privateKey = pair.privateKey;
  // expiresAt in the past: never picked for signing by another test on this database (see oauth.test.ts).
  await db.insert(jwks).values({ id: kid, publicKey: JSON.stringify(await exportJWK(pair.publicKey)), privateKey: "test-only-not-used", alg: "EdDSA", crv: "Ed25519", expiresAt: new Date(0) });
});
afterAll(() => sql.end());

type Conn = { userId: string; orgId: string; wsId: string; clientId: string; email: string };
async function person(): Promise<Omit<Conn, "clientId">> {
  const [o] = await db.insert(organizations).values({ name: `ts-${uniq()}` }).returning();
  const [w] = await db.insert(workspaces).values({ orgId: o!.id, name: "A" }).returning();
  const userId = `u-${uniq()}`;
  const email = `${userId}@example.test`;
  await db.insert(users).values({ id: userId, name: "T", email, twoFactorEnabled: true });
  await db.insert(memberships).values({ orgId: o!.id, userId, role: "owner" });
  return { userId, orgId: o!.id, wsId: w!.id, email };
}
async function oauthConn(toolsets?: string[] | null): Promise<Conn> {
  const p = await person();
  const clientId = `client-${uniq()}`;
  await db.insert(oauthClients).values({ id: randomUUID(), clientId, name: "Claude", redirectUris: ["https://claude.ai/cb"] });
  await approveConnection(db, { userId: p.userId, orgId: p.orgId, clientId, clientName: "Claude", redirectHost: "claude.ai", access: "write", fullAutonomy: false, toolsets });
  return { ...p, clientId };
}
const jwtFor = (c: Conn) =>
  new SignJWT({ client_id: c.clientId, azp: c.clientId, org_id: c.orgId, scope: "mcp:read mcp:write offline_access" })
    .setProtectedHeader({ alg: "EdDSA", kid, typ: "at+jwt" })
    .setIssuer(addresses.issuer)
    .setAudience(addresses.resource)
    .setSubject(c.userId)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(privateKey);
async function sgmb(toolsets?: string[], p?: Omit<Conn, "clientId">) {
  const who = p ?? (await person());
  const { token } = await createApiToken(db, { email: who.email, toolsets });
  return { token, ...who };
}

let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => {
  server = await startServer(0, { db, oauth: addresses, rateLimits: { authFailuresPerMinute: 1000, requestsPerMinute: 100_000, proxyHops: 1 } });
});
afterAll(() => server.close());

type Result = {
  tools?: { name: string }[];
  instructions?: string;
  isError?: boolean;
  content?: { text: string }[];
  structuredContent?: { proposalId?: string; preview?: { summary: string }; token?: { toolsets: string[] | null } };
};
const rpc = async (token: string, method: string, params: unknown = {}) => {
  const res = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-forwarded-for": "203.0.113.1", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { error?: { message: string }; result?: Result };
};
const names = async (token: string) => (await rpc(token, "tools/list")).result!.tools!.map((t) => t.name);
const callByName = async (token: string, name: string, args: unknown = {}) => {
  const body = await rpc(token, "tools/call", { name, arguments: args });
  return { isError: !!body.error || !!body.result?.isError, text: body.error?.message ?? body.result?.content?.map((x) => x.text).join(" ") ?? "", result: body.result };
};

describe("tool sets over /mcp", () => {
  it("Done when: a Business Profile token lists no seo_ tool; an SEO token lists every one and no posts_list (counts printed)", async () => {
    const bp = await names((await sgmb(["business_profile"])).token);
    const seo = await names((await sgmb(["seo"])).token);
    const seoAll = actions.filter((a) => a.name.startsWith("seo.")).map((a) => toolNameFor(a.name));
    expect(seoAll.length).toBeGreaterThanOrEqual(4);
    expect(bp.filter((n) => n.startsWith("seo_"))).toEqual([]);
    expect(bp).toContain("posts_list");
    expect(bp).toContain("apiTokens_current");
    expect(seo.filter((n) => n.startsWith("seo_")).sort()).toEqual([...seoAll].sort());
    expect(seo).not.toContain("posts_list");
    expect(seo).toContain("apiTokens_current");
    console.log(`[toolsets] sgmb_ token: business_profile lists ${bp.length}, seo lists ${seo.length}`);
  });

  it("the default (null) lists exactly what main listed: every action for a token, the directory profile for OAuth (count and names)", async () => {
    const viaToken = await names((await sgmb()).token);
    const viaOAuth = await names(await jwtFor(await oauthConn()));
    const wantToken = actions.map((a) => toolNameFor(a.name));
    const wantOAuth = directoryActions(actions).map((a) => toolNameFor(a.name));
    expect(viaToken.length).toBeGreaterThan(200); // fail on zero
    expect(viaToken).toContain("postImages_generate"); // canary: the full set still has it
    expect(viaOAuth).not.toContain("postImages_generate");
    expect(viaToken).toEqual(wantToken);
    expect(viaOAuth).toEqual(wantOAuth);
    // every selectable set ticked is stored as null and lists the same
    const all = await names(await jwtFor(await oauthConn(["business_profile", "reviews", "rank_tracking", "seo", "reports", "settings"])));
    expect(all).toEqual(wantOAuth);
    console.log(`[toolsets] default: sgmb_ ${viaToken.length} tools, OAuth ${viaOAuth.length} tools`);
  });

  it("an OAuth connection set to SEO lists the directory core plus the seo_ tools, a subset of its directory profile, no postImages_generate", async () => {
    const c = await oauthConn(["seo"]);
    const got = await names(await jwtFor(c));
    const dir = directoryActions(actions).map((a) => toolNameFor(a.name));
    const seoTools = dir.filter((n) => n.startsWith("seo_"));
    expect(seoTools.length).toBeGreaterThanOrEqual(4);
    expect(got.every((n) => dir.includes(n))).toBe(true);
    expect(got).toEqual(expect.arrayContaining(seoTools));
    expect(got).toContain("apiTokens_current");
    expect(got).not.toContain("postImages_generate");
    expect(got).not.toContain("posts_list");
    expect(got.length).toBe(seoTools.length + 8);
    console.log(`[toolsets] OAuth seo: ${got.length} of ${dir.length}`);
  });

  it("no admin or platform tool becomes reachable by choosing sets: every selection is inside what the connection already had", async () => {
    const c = await oauthConn(["settings", "reports"]);
    const got = await names(await jwtFor(c));
    const excluded = Object.keys(DIRECTORY_EXCLUDED).map(toolNameFor); // admin-only, money, AI image, refused-to-token tools
    expect(excluded).toContain("monitoring_overview"); // canary
    expect(excluded).toContain("apiTokens_create");
    for (const hidden of excluded) expect(got, hidden).not.toContain(hidden);
    expect(got).toContain("webhooks_list");
  });

  it("a tool outside the chosen sets is refused when called by name; the same call with an unlimited token is not", async () => {
    const limited = await callByName((await sgmb(["seo"])).token, "posts_list");
    expect(limited.isError).toBe(true);
    expect(limited.text).toMatch(/not found|unknown tool/i);
    const open = await callByName((await sgmb()).token, "posts_list");
    expect(open.text).not.toMatch(/not found|unknown tool/i);
    const oauthLimited = await callByName(await jwtFor(await oauthConn(["seo"])), "posts_list");
    expect(oauthLimited.isError).toBe(true);
    expect(oauthLimited.text).toMatch(/not found|unknown tool/i);
  });

  it("a SEO-only token still gets a proposal for seo_keywords_research whose preview names a price (previews that read other sets still work)", async () => {
    const t = await sgmb(["seo"]);
    const out = await callByName(t.token, "seo_keywords_research", { workspaceId: t.wsId, seed: "plumber", countryIso: "US", city: "Austin,Texas,United States", maxChargeUsd: 5 });
    expect(out.isError, out.text).toBe(false);
    const sc = out.result!.structuredContent!;
    expect(sc.proposalId).toBeTruthy();
    expect(sc.preview?.summary).toMatch(/\$\d+\.\d\d/);
  });

  it("initialize names the chosen sets when limited, and says nothing about sets when not", async () => {
    const init = (token: string) =>
      rpc(token, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    const limited = (await init((await sgmb(["seo", "reviews"])).token)).result!.instructions as string;
    expect(limited).toMatch(/SEO/);
    expect(limited).toMatch(/Reviews/);
    expect(limited).toMatch(/do not change what this connection may do/);
    expect(limited).toMatch(/fixed for this API token/);
    expect(limited).not.toMatch(/Connected apps/);
    const viaOAuth = (await init(await jwtFor(await oauthConn(["seo"])))).result!.instructions as string;
    expect(viaOAuth).toMatch(/Settings, API tokens, Connected apps/);
    expect(viaOAuth).not.toMatch(/fixed for this API token/);
    const open = (await init((await sgmb()).token)).result!.instructions;
    expect(open ?? "").not.toMatch(/tool sets/i);
  });

  it("apiTokens_current over the connection returns its sets", async () => {
    const out = await callByName((await sgmb(["seo"])).token, "apiTokens_current");
    expect(out.isError).toBe(false);
    expect(out.result!.structuredContent!.token!.toolsets).toEqual(["seo"]);
  });
});
