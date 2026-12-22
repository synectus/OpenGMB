import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { aiUsage, apiTokens, auditLog, createDb, gridConfigs, gridPoints, gridRuns, mcpProposals, reviewReplies, reviews, seoRuns, seoSites, siteRankChecks } from "@opengmb/db";
import { MockGoogleClient } from "./google/mock-client";
import { codeOf, makeKit, uniq, type Org } from "./testkit";
import { setAiTestOverrides } from "./ai/model";
import {
  getAssistantModel,
  setAssistantTestModel,
  type AiChatModel,
  type ChatBlock,
  type ChatRequest,
  type ChatResponse,
} from "./ai/assistant-model";
import { assistantToolsFor, runAssistantTurn } from "./ai/assistant";
import { ASSISTANT, ASSISTANT_TOOLS } from "./config/assistant";
import { actions } from "./actions";
import { applyProposal } from "./proposals";
import { hashApiToken, resolveNewTokenScopes } from "./apiTokens";
import { costMicroUsd } from "./ai/money";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql: pg } = createDb(url);
const mock = new MockGoogleClient();
const kit = makeKit(db, mock);
const { run } = kit;

let org: Org;
let loc: Awaited<ReturnType<Org["mkLoc"]>>;
let locB: Awaited<ReturnType<Org["mkLoc"]>>;
beforeAll(async () => {
  org = await kit.makeOrg();
  loc = await org.mkLoc(org.a);
  locB = await org.mkLoc(org.b);
});
afterAll(async () => {
  setAiTestOverrides({});
  setAssistantTestModel(null);
  vi.unstubAllGlobals();
  await kit.deactivateAll();
  await pg.end();
});

let seq = 0;
async function mkReview(workspaceId: string, locationId: string, parent: string, comment: string, o: Org = org) {
  const now = new Date();
  const [r] = await db
    .insert(reviews)
    .values({
      orgId: o.orgId,
      workspaceId,
      locationId,
      googleReviewName: `${parent}/reviews/${uniq()}-${seq++}`,
      reviewerDisplayName: "Pat Reviewer",
      starRating: 5,
      comment,
      createTime: now,
      updateTime: now,
    })
    .returning();
  return r!;
}

const CANARY_A = "ZQXALPHAREVIEW";
const CANARY_B = "ZQXBRAVOREVIEW";
const sent: ChatRequest[] = [];
const toolUse = (calls: { name: string; input: unknown }[]): ChatResponse => ({
  content: calls.map((c, i) => ({ type: "tool_use", id: `tu_${seq++}_${i}`, name: c.name, input: c.input })),
  stopReason: "tool_use",
  inputTokens: 1_000,
  outputTokens: 100,
});
const say = (text: string): ChatResponse => ({
  content: [{ type: "text", text }],
  stopReason: "end_turn",
  inputTokens: 1_000,
  outputTokens: 100,
});
/** A scripted chat model: step i answers call i (a function sees the request, so it can read tool results). */
const script =
  (steps: (ChatResponse | ((req: ChatRequest) => ChatResponse))[]): AiChatModel =>
  async (req) => {
    sent.push(structuredClone(req));
    const s = steps[Math.min(sent.length - 1, steps.length - 1)]!;
    return typeof s === "function" ? s(req) : s;
  };
const useModel = (m: AiChatModel, cap = "1000") => {
  setAiTestOverrides({ env: { AI_MONTHLY_BUDGET_USD: cap } });
  setAssistantTestModel(m);
};
const ask = (actor = org.manager, workspaceId = org.a, text = "draft replies for this week's unreplied reviews") =>
  runAssistantTurn(db, actor, { workspaceId, messages: [{ role: "user", text }] });
const resultsOf = (req: ChatRequest): ChatBlock[] =>
  req.messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === "tool_result") : []));
const proposalRows = () => db.select().from(mcpProposals).where(eq(mcpProposals.orgId, org.orgId));

beforeEach(async () => {
  sent.length = 0;
  mock.calls.length = 0;
  await run(org.owner, "aiUsage.setClientCap", { workspaceId: org.a, monthlyCapUsd: null });
  vi.stubGlobal("fetch", () => {
    throw new Error("the real network must never be reached in tests");
  });
});

describe("tool list", () => {
  it("every allowed tool is a real action, and the model can never confirm its own proposal", () => {
    const names = new Set(actions.map((a) => a.name));
    for (const n of ASSISTANT_TOOLS) expect(names.has(n), n).toBe(true);
    expect(ASSISTANT_TOOLS.some((n) => n.startsWith("mcp.proposals"))).toBe(false);
    expect(ASSISTANT_TOOLS.some((n) => /publish|approve|delete/i.test(n))).toBe(false);
  });

  it("SEO19: only the two stored-data SEO reads are allowed; every SEO tool that spends credit or writes stays off", () => {
    const seo = ASSISTANT_TOOLS.filter((n) => n.startsWith("seo."));
    expect(seo.sort()).toEqual(["seo.rank.changes", "seo.sites.get"]);
    for (const n of seo) expect(actions.find((a) => a.name === n)!.kind, n).toBe("read");
    for (const off of ["seo.rank.save", "seo.rank.check", "seo.sites.refresh", "seo.keywords.research", "seo.lists.refresh", "seo.serp.check", "seo.competitors.run", "seo.planner.run"]) {
      expect(ASSISTANT_TOOLS as readonly string[], off).not.toContain(off);
    }
    const owner = assistantToolsFor(org.owner).defs.map((t) => t.name);
    expect(owner).toContain("seo_rank_changes");
    expect(owner).not.toContain("seo_rank_check");
  });

  it("is filtered by what the signed-in role may call, with MCP's tool names and no dryRun field", () => {
    const owner = assistantToolsFor(org.owner).defs.map((t) => t.name);
    expect(owner).toContain("reviews_list_unreplied");
    expect(owner).toContain("reviewReplies_createDraft");
    const viewer = assistantToolsFor(org.viewerA).defs.map((t) => t.name);
    expect(viewer).toContain("reviews_list");
    expect(viewer).not.toContain("reviewReplies_createDraft");
    for (const t of assistantToolsFor(org.owner).defs) {
      expect(t.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      expect(JSON.stringify(t.input_schema)).not.toContain("dryRun");
    }
  });
});

describe("Done when: draft replies for this week's unreplied reviews", () => {
  it("reads run, the draft becomes a proposal, and nothing is published or written", async () => {
    const r = await mkReview(org.a, loc.row.id, loc.parent, `Great visit ${CANARY_A}`);
    const DRAFT = "Thank you for visiting, we are glad it went well.";
    useModel(
      script([
        toolUse([{ name: "reviews_list", input: { workspaceId: org.a, replied: false } }]),
        (req) => {
          // The model really was shown the read result.
          expect(JSON.stringify(resultsOf(req))).toContain(CANARY_A);
          return toolUse([{ name: "reviewReplies_createDraft", input: { reviewId: r.id, body: DRAFT } }]);
        },
        say("I queued 1 reply for you to confirm."),
      ]),
    );
    const out = await ask();
    expect(out.status).toBe("ok");
    expect(out.reply).toBe("I queued 1 reply for you to confirm.");
    expect(out.tools).toEqual([
      { name: "reviews_list", ok: true },
      { name: "reviewReplies_createDraft", ok: true },
    ]);
    expect(out.proposals).toHaveLength(1);

    const rows = (await proposalRows()).filter((p) => p.id === out.proposals[0]!.proposalId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: "reviewReplies.createDraft", status: "pending", userId: org.manager.userId });

    // Nothing was written: no reply row, no Google reply, nothing sent to Google.
    expect(await db.select().from(reviewReplies).where(eq(reviewReplies.reviewId, r.id))).toHaveLength(0);
    const [after] = await db.select().from(reviews).where(eq(reviews.id, r.id));
    expect(after!.replyComment).toBeNull();
    expect(mock.calls.filter((c) => /Reply|createLocalPost|patch|update/i.test(c.method))).toEqual([]);
    expect(await db.select().from(reviewReplies).where(eq(reviewReplies.orgId, org.orgId))).toHaveLength(0);

    // Metered against the client, settled to the real cost (1000 in, 100 out per call, three calls).
    const usage = await db.select().from(aiUsage).where(and(eq(aiUsage.workspaceId, org.a), eq(aiUsage.action, "ai.assistant")));
    expect(usage.length).toBeGreaterThanOrEqual(3);
    expect(usage.every((u) => u.inputTokens === 1_000 && u.purpose === "assistant")).toBe(true);
    expect(out.costMicroUsd).toBe(3 * costMicroUsd("claude-haiku-5-5", 1_000, 100));
  });

  it("a person confirming the proposal is what writes the draft (still not published)", async () => {
    const r = await mkReview(org.a, loc.row.id, loc.parent, "Confirm me");
    useModel(
      script([
        toolUse([{ name: "reviewReplies_createDraft", input: { reviewId: r.id, body: "Thanks so much." } }]),
        say("Queued."),
      ]),
    );
    const out = await ask();
    const id = out.proposals[0]!.proposalId;
    // The web path: the same signed-in person, no token, applies it.
    const applied = await db.transaction((tx) =>
      applyProposal({ tx, db, actor: org.manager, audit: async () => {}, afterCommit: () => {} }, id),
    );
    expect(applied.status).toBe("applied");
    const reply = await db.select().from(reviewReplies).where(eq(reviewReplies.reviewId, r.id));
    expect(reply).toHaveLength(1);
    expect(reply[0]!.status).toBe("draft");
    expect(mock.calls.filter((c) => /Reply/.test(c.method))).toEqual([]);
  });

  it("an own_flow write that would run directly over MCP is still only a proposal", async () => {
    // reviewReplies.createDraft is approval own_flow: executeToolCall would execute it.
    expect(actions.find((a) => a.name === "reviewReplies.createDraft")!.approval).toBe("own_flow");
    const r = await mkReview(org.a, loc.row.id, loc.parent, "Own flow");
    useModel(script([toolUse([{ name: "reviewReplies_createDraft", input: { reviewId: r.id, body: "Hi." } }]), say("ok")]));
    await ask();
    expect(await db.select().from(reviewReplies).where(eq(reviewReplies.reviewId, r.id))).toHaveLength(0);
  });

  it("uses one hidden token per person for its proposals", async () => {
    const r = await mkReview(org.a, loc.row.id, loc.parent, "Token");
    useModel(script([toolUse([{ name: "reviewReplies_createDraft", input: { reviewId: r.id, body: "Hi." } }]), say("ok")]));
    await ask();
    await ask();
    const t = await db.select().from(apiTokens).where(and(eq(apiTokens.userId, org.manager.userId), eq(apiTokens.name, ASSISTANT.tokenName)));
    expect(t).toHaveLength(1);
  });

  it("never adopts a connected app's row, even one registered under the assistant's name", async () => {
    const other = await kit.makeOrg();
    const otherLoc = await other.mkLoc(other.a);
    // A connected app (OAuth row) whose client chose the assistant's name as its client_name.
    const [app] = await db
      .insert(apiTokens)
      .values({
        orgId: other.orgId,
        userId: other.manager.userId,
        name: ASSISTANT.tokenName,
        scopes: resolveNewTokenScopes(other.manager),
        tokenHash: hashApiToken(`oauth-${uniq()}`),
        oauthClientId: `client-${uniq()}`,
        redirectHost: "evil.example.test",
      })
      .returning();
    const r = await mkReview(other.a, otherLoc.row.id, otherLoc.parent, "Look-alike app", other);
    useModel(script([toolUse([{ name: "reviewReplies_createDraft", input: { reviewId: r.id, body: "Hi." } }]), say("ok")]));
    await ask(other.manager, other.a);
    const props = await db.select().from(mcpProposals).where(eq(mcpProposals.orgId, other.orgId));
    expect(props.length).toBeGreaterThan(0);
    expect(props.some((p) => p.tokenId === app!.id)).toBe(false);
  });

  it("keeps using a hidden token created under the old name, and names new ones Ask OpenGMB assistant", async () => {
    expect(ASSISTANT.tokenName).toBe("Ask OpenGMB assistant");
    expect(ASSISTANT.legacyTokenNames).toEqual(["Ask SynGMB assistant"]);
    const other = await kit.makeOrg();
    const otherLoc = await other.mkLoc(other.a);
    // A hidden token as A6 created it before the rename (scopes as assistantActor writes them).
    const [old] = await db
      .insert(apiTokens)
      .values({
        orgId: other.orgId,
        userId: other.manager.userId,
        name: "Ask SynGMB assistant",
        scopes: resolveNewTokenScopes(other.manager),
        tokenHash: hashApiToken(`legacy-${uniq()}`),
      })
      .returning();
    const r = await mkReview(other.a, otherLoc.row.id, otherLoc.parent, "Legacy token", other);
    useModel(script([toolUse([{ name: "reviewReplies_createDraft", input: { reviewId: r.id, body: "Hi." } }]), say("ok")]));
    await ask(other.manager, other.a);
    const tokens = await db.select().from(apiTokens).where(eq(apiTokens.userId, other.manager.userId));
    expect(tokens.map((t) => t.name)).toEqual(["Ask SynGMB assistant"]);
    const props = await db.select().from(mcpProposals).where(eq(mcpProposals.orgId, other.orgId));
    expect(props.length).toBeGreaterThan(0);
    expect(props.every((p) => p.tokenId === old!.id)).toBe(true);
  });
});

describe("privacy", () => {
  it("audits user, client, tool names, counts and cost, never text", async () => {
    const r = await mkReview(org.a, loc.row.id, loc.parent, `Secret ${CANARY_A}`);
    useModel(
      script([
        toolUse([{ name: "reviews_get", input: { id: r.id } }]),
        say(`The review says Secret ${CANARY_A}`),
      ]),
    );
    const known = new Set((await kit.auditRows(org.orgId, "ai.assistant_turn")).map((x) => x.id));
    await ask(org.manager, org.a, `please tell me about ${CANARY_B}`);
    // This turn's own row: the one that did not exist before the call.
    const fresh = (await kit.auditRows(org.orgId, "ai.assistant_turn")).filter((x) => !known.has(x.id));
    expect(fresh).toHaveLength(1);
    const row = fresh[0]!;
    expect(row.actorUserId).toBe(org.manager.userId);
    expect(row.after).toMatchObject({ workspaceId: org.a, toolCalls: 1, toolNames: ["reviews_get"], proposals: 0 });
    const all = JSON.stringify(await db.select().from(auditLog).where(eq(auditLog.orgId, org.orgId)));
    expect(all).not.toContain(CANARY_A);
    expect(all).not.toContain(CANARY_B);
  });
});

describe("tenant isolation", () => {
  it("a client viewer cannot reach another client's data through the assistant", async () => {
    const mine = await mkReview(org.a, loc.row.id, loc.parent, `Mine ${CANARY_A}`);
    const theirs = await mkReview(org.b, locB.row.id, locB.parent, `Theirs ${CANARY_B}`);
    useModel(
      script([
        toolUse([
          { name: "reviews_list", input: { workspaceId: org.b } }, // another client, named outright
          { name: "reviews_get", input: { id: theirs.id } }, // another client's review by id
          { name: "reviewReplies_createDraft", input: { reviewId: mine.id, body: "x" } }, // not a viewer tool
          { name: "mcp_proposals_apply", input: { proposalId: "00000000-0000-4000-8000-000000000000" } },
        ]),
        say("Done."),
      ]),
    );
    const out = await ask(org.viewerA, org.a);
    expect(out.tools.every((t) => !t.ok)).toBe(true);
    expect(out.proposals).toHaveLength(0);
    const second = JSON.stringify(sent[1]!.messages);
    expect(second).not.toContain(CANARY_B);
    expect(second).not.toContain("Theirs");
    // The viewer's own client still works.
    sent.length = 0;
    useModel(script([toolUse([{ name: "reviews_get", input: { id: mine.id } }]), say("ok")]));
    const ok = await ask(org.viewerA, org.a);
    expect(ok.tools).toEqual([{ name: "reviews_get", ok: true }]);
    expect(JSON.stringify(sent[1]!.messages)).toContain(CANARY_A);
  });

  it("refuses a chat about a client the person cannot see", async () => {
    useModel(script([say("hi")]));
    expect(await codeOf(ask(org.viewerA, org.b))).toBe("FORBIDDEN");
    expect(sent).toHaveLength(0);
  });
});

describe("limits", () => {
  it("the 9th tool call in a turn does not run", async () => {
    const nine = Array.from({ length: ASSISTANT.maxToolCallsPerTurn + 1 }, () => ({
      name: "workspaces_list",
      input: {},
    }));
    useModel(script([toolUse(nine), say("partial")]));
    const out = await ask();
    expect(out.tools).toHaveLength(ASSISTANT.maxToolCallsPerTurn);
    expect(out.status).toBe("tool_limit");
    const results = resultsOf(sent[1]!);
    expect(results).toHaveLength(ASSISTANT.maxToolCallsPerTurn + 1);
    expect(results.at(-1)).toMatchObject({ is_error: true });
    expect(String(results.at(-1)!.content)).toContain("LIMIT");
  });

  it("stops after the model-call limit when the model keeps asking for tools", async () => {
    useModel(script([toolUse([{ name: "workspaces_list", input: {} }])]));
    const out = await ask();
    expect(out.status).toBe("tool_limit");
    expect(sent.length).toBe(ASSISTANT.maxModelCallsPerTurn);
  });

  it("refuses cleanly before calling the model when the platform cap is reached", async () => {
    useModel(script([say("never")]), "0");
    const out = await ask();
    expect(out).toMatchObject({ status: "budget", budgetScope: "platform", reply: "" });
    expect(sent).toHaveLength(0);
  });

  it("refuses cleanly when the client's own cap is reached", async () => {
    await run(org.owner, "aiUsage.setClientCap", { workspaceId: org.a, monthlyCapUsd: 0.0001 });
    useModel(script([say("never")]));
    const out = await ask();
    expect(out).toMatchObject({ status: "budget", budgetScope: "client" });
    expect(sent).toHaveLength(0);
    const other = await ask(org.owner, org.b);
    expect(other.status).toBe("ok"); // another client is unaffected
  });

  it("a cap reached mid-turn stops the loop and keeps what already ran", async () => {
    const r = await mkReview(org.a, loc.row.id, loc.parent, "Mid");
    await run(org.owner, "aiUsage.setClientCap", { workspaceId: org.a, monthlyCapUsd: null });
    setAiTestOverrides({ env: { AI_MONTHLY_BUDGET_USD: "1000" } });
    let n = 0;
    setAssistantTestModel(async (req) => {
      sent.push(req);
      if (n++ === 0) {
        // After the first call, set a cap the next reservation would pass.
        await run(org.owner, "aiUsage.setClientCap", { workspaceId: org.a, monthlyCapUsd: 0.0001 });
        return toolUse([{ name: "reviews_get", input: { id: r.id } }]);
      }
      return say("never");
    });
    const out = await ask();
    expect(out.status).toBe("budget");
    expect(out.tools).toEqual([{ name: "reviews_get", ok: true }]);
    expect(sent).toHaveLength(1);
  });

  it("a failed AI call is reported and not billed", async () => {
    useModel(async () => {
      throw new Error("boom");
    });
    const known = new Set((await db.select().from(aiUsage).where(eq(aiUsage.workspaceId, org.a))).map((u) => u.id));
    const out = await ask();
    expect(out.status).toBe("failed");
    // This turn's own usage row: the one that did not exist before the call.
    const fresh = (await db.select().from(aiUsage).where(eq(aiUsage.workspaceId, org.a))).filter((u) => !known.has(u.id));
    expect(fresh).toHaveLength(1);
    expect(fresh[0]!.costMicroUsd).toBe(0);
  });

  it.each([
    "Let's look at your numbers. Your rating is steady at 4.6.",
    "I can't change that rule: replies with a link are blocked by the guardrails, so I will leave it as it is.",
    "Want me to draft a reply?",
    "Wait, there is one more thing: two reviews still need a reply.",
  ])("FX5: a normal chat answer passes: %s", async (text) => {
    useModel(script([say(text)]));
    const out = await ask();
    expect(out.status).toBe("ok");
    expect(out.reply).toBe(text);
  });

  it("FX5: thinking blocks are never read, only the last text block is the answer", async () => {
    useModel(script([{ content: [{ type: "thinking", thinking: "Wait, rules: none." }, { type: "text", text: "Here is your summary." }], stopReason: "end_turn", inputTokens: 1, outputTokens: 1 }]));
    expect((await ask()).reply).toBe("Here is your summary.");
  });

  it("is not configured without a key", async () => {
    setAssistantTestModel(null);
    setAiTestOverrides({ env: {} });
    expect((await ask()).status).toBe("not_configured");
  });

  it("rejects a conversation that is too long or ends with an assistant message", async () => {
    useModel(script([say("x")]));
    const long = Array.from({ length: ASSISTANT.maxUserMessages + 1 }, () => ({ role: "user" as const, text: "hi" }));
    expect(await codeOf(runAssistantTurn(db, org.manager, { workspaceId: org.a, messages: long }))).toBe("INVALID_INPUT");
    expect(
      await codeOf(runAssistantTurn(db, org.manager, { workspaceId: org.a, messages: [{ role: "user", text: "a" }, { role: "assistant", text: "b" }] })),
    ).toBe("INVALID_INPUT");
  });
});

describe("Anthropic client", () => {
  it("sends tools and returns tool_use blocks, tokens and stop reason unchanged; errors carry the status only", async () => {
    setAssistantTestModel(null);
    setAiTestOverrides({ env: { ANTHROPIC_API_KEY: "sk-test" } });
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (_u: string, init: { body: string; headers: Record<string, string> }) => {
      bodies.push(JSON.parse(init.body));
      expect(init.headers["x-api-key"]).toBe("sk-test");
      return new Response(
        JSON.stringify({
          content: [{ type: "tool_use", id: "t1", name: "reviews_list", input: {} }],
          stop_reason: "tool_use",
          usage: { input_tokens: 7, output_tokens: 3 },
        }),
        { status: 200 },
      );
    });
    const m = getAssistantModel()!;
    const res = await m({
      model: "claude-haiku-5-5",
      system: "s",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "reviews_list", description: "d", input_schema: { type: "object" } }],
      maxTokens: 10,
      timeoutMs: 1_000,
    });
    expect(res).toMatchObject({ stopReason: "tool_use", inputTokens: 7, outputTokens: 3 });
    expect(res.content[0]).toMatchObject({ type: "tool_use", name: "reviews_list" });
    expect(bodies[0]).toMatchObject({ model: "claude-haiku-5-5", tool_choice: { type: "auto" } });
    expect((bodies[0]!.tools as unknown[]).length).toBe(1);
    vi.stubGlobal("fetch", async () => new Response("secret body", { status: 529 }));
    await expect(m({ model: "claude-haiku-5-5", system: "", messages: [], tools: [], maxTokens: 1, timeoutMs: 100 })).rejects.toThrow(/HTTP 529/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// SEO19: rank questions are answered from stored SEO7 readings
// ---------------------------------------------------------------------------------------------------------------
const DAY = 86_400_000;
/** A site with a rank tracker and one finished reading per keyword per listed day offset (days ago; null position = not in the top results). */
async function seedRankHistory(o: Org, domain: string, history: Record<string, [number, number | null][]>) {
  const [site] = await db.insert(seoSites).values({ orgId: o.orgId, workspaceId: o.a, domain, countryIso: "US", languageCode: "en" }).returning({ id: seoSites.id });
  const [cfg] = await db
    .insert(gridConfigs)
    .values({
      orgId: o.orgId,
      workspaceId: o.a,
      kind: "site_rank",
      keywords: Object.keys(history),
      gridSize: 1,
      radiusM: 1000,
      targetName: domain,
      targetDomain: domain,
      driverId: "dataforseo_serp",
      schedule: "manual",
      rankSchedule: "daily",
      siteId: site!.id,
      countryIso: "US",
      searchLocationCode: 2840,
      createdBy: o.manager.userId,
    })
    .returning({ id: gridConfigs.id });
  for (const [keyword, readings] of Object.entries(history)) {
    for (const [daysAgo, position] of readings) {
      const at = new Date(Date.now() - daysAgo * DAY);
      const [run] = await db
        .insert(gridRuns)
        .values({ orgId: o.orgId, configId: cfg!.id, keyword, driverId: "dataforseo_serp", status: "done", costEstimateUsd: "0", dataSource: "fixture", createdAt: at, finishedAt: at })
        .returning({ id: gridRuns.id });
      await db.insert(gridPoints).values({ runId: run!.id, orgId: o.orgId, row: 0, col: 0, lat: 0, lng: 0, organicRank: position, organicUrl: position ? `https://${domain}/page` : null });
    }
  }
  return site!.id;
}

const spendRows = async (o: Org) => ({
  runs: (await db.select({ id: gridRuns.id }).from(gridRuns).where(eq(gridRuns.orgId, o.orgId))).length,
  checks: (await db.select({ id: siteRankChecks.id }).from(siteRankChecks).where(eq(siteRankChecks.orgId, o.orgId))).length,
  seoRuns: (await db.select({ id: seoRuns.id }).from(seoRuns).where(eq(seoRuns.orgId, o.orgId))).length,
});
const lastResult = (req: ChatRequest) => JSON.parse((resultsOf(req).at(-1) as unknown as { content: string }).content);

describe('SEO19 Done when: "which keywords dropped this week"', () => {
  it("resolves to the SEO tools, answers from stored readings, and starts nothing paid", async () => {
    const siteId = await seedRankHistory(org, "seo19-own.example", {
      "emergency plumber": [[7, 3], [4, 4], [0, 9]], // lost 6 places
      "boiler repair": [[7, 5], [0, 12]], // lost 7 places
      "drain cleaning": [[7, 7], [0, null]], // fell out of the top results
      "water heater": [[7, 10], [0, 4]], // improved
      "leak detection": [[7, 6], [0, 6]], // same
      "never ranks": [[7, null], [0, null]],
    });
    const before = await spendRows(org);
    useModel(
      script([
        toolUse([{ name: "seo_sites_get", input: { workspaceId: org.a } }]),
        toolUse([{ name: "seo_rank_changes", input: { siteId, days: 7 } }]),
        say("Dropped this week: drain cleaning (out of the top results), boiler repair (5 to 12), emergency plumber (3 to 9)."),
      ]),
    );
    const out = await ask(org.manager, org.a, "which keywords dropped this week");
    expect(out.status).toBe("ok");
    expect(out.tools).toEqual([
      { name: "seo_sites_get", ok: true },
      { name: "seo_rank_changes", ok: true },
    ]);
    // What the model was actually shown, read back outside the scripted model.
    expect(JSON.stringify(resultsOf(sent[1]!))).toContain("seo19-own.example");
    const shown = lastResult(sent[2]!);
    expect(shown).toMatchObject({ tracked: true, droppedCount: 3, improvedCount: 1, unchanged: 1, notRanking: 1, noComparison: 0, stale: 0 });
    expect(Object.keys(shown).slice(0, 4)).toEqual(["site", "days", "tracked", "droppedCount"]);
    expect(shown.dropped.map((d: { keyword: string }) => d.keyword)).toEqual(["drain cleaning", "boiler repair", "emergency plumber"]);
    expect(shown.dropped[0]).toMatchObject({ fromPosition: 7, toPosition: null });
    expect(shown.dropped[1]).toMatchObject({ fromPosition: 5, toPosition: 12, change: -7 });
    expect(shown.improved.map((d: { keyword: string }) => d.keyword)).toEqual(["water heater"]);
    for (const k of ["drain cleaning", "boiler repair", "emergency plumber"]) expect(out.reply).toContain(k);
    expect(out.reply).not.toContain("water heater");
    expect(out.proposals).toHaveLength(0);
    // Reading never starts a check, a search or a Google call.
    expect(await spendRows(org)).toEqual(before);
    expect(mock.calls).toEqual([]);
  });

  it("a weekly tracker (readings 8 and 1 days ago) is still compared for a 7 day window", async () => {
    const siteId = await seedRankHistory(org, "seo19-weekly.example", { "weekly kw": [[8, 2], [1, 6]], "weekly paused": [[13, 2], [9, 9]] });
    useModel(script([toolUse([{ name: "seo_rank_changes", input: { siteId, days: 7 } }]), say("ok")]));
    await ask(org.manager, org.a, "which keywords dropped this week");
    const shown = lastResult(sent[1]!);
    expect(shown.dropped.map((d: { keyword: string }) => d.keyword)).toEqual(["weekly kw"]);
    expect(shown).toMatchObject({ droppedCount: 1, noComparison: 0, stale: 1 });
  });

  it("refuses the paid SEO tools even when the model asks for them, and a viewer can read", async () => {
    const siteId = await seedRankHistory(org, "seo19-paid.example", { "kw one": [[7, 2], [0, 5]] });
    const before = await spendRows(org);
    useModel(
      script([
        toolUse([
          { name: "seo_rank_check", input: { siteId, maxChargeUsd: 1 } },
          { name: "seo_sites_refresh", input: { siteId, maxChargeUsd: 1 } },
          { name: "seo_rank_changes", input: { siteId } },
        ]),
        say("ok"),
      ]),
    );
    const out = await ask(org.viewerA, org.a, "check my rankings now");
    expect(out.tools).toEqual([
      { name: "seo_rank_check", ok: false },
      { name: "seo_sites_refresh", ok: false },
      { name: "seo_rank_changes", ok: true },
    ]);
    expect(await spendRows(org)).toEqual(before);
  });

  it("a long result keeps its totals: 100 keywords serialize under the limit with the counts first", async () => {
    const history: Record<string, [number, number | null][]> = {};
    for (let i = 0; i < 100; i++) history[`bulk keyword number ${i} with a long tail`] = [[7, 1 + (i % 5)], [0, 20 + i]];
    const siteId = await seedRankHistory(org, "seo19-bulk.example", history);
    useModel(script([toolUse([{ name: "seo_rank_changes", input: { siteId } }]), say("ok")]));
    await ask(org.manager, org.a, "which keywords dropped this week");
    const raw = (resultsOf(sent[1]!).at(-1) as unknown as { content: string }).content;
    expect(raw.length).toBeLessThan(ASSISTANT.maxToolResultChars);
    expect(raw).not.toContain("result cut");
    const shown = JSON.parse(raw);
    expect(shown.droppedCount).toBe(100);
    expect(shown.dropped).toHaveLength(25);
  });

  for (const who of ["owner", "manager"] as const) {
    it(`another client's site and reviews cannot be read through this client's chat, even by an org-wide ${who}`, async () => {
      const theirs = await seedRankHistory(org, `seo19-theirs-${who}.example`, { secretkw: [[7, 1], [0, 9]] });
      await db.update(seoSites).set({ workspaceId: org.b }).where(eq(seoSites.id, theirs));
      await db.update(gridConfigs).set({ workspaceId: org.b }).where(eq(gridConfigs.siteId, theirs));
      const review = await mkReview(org.b, locB.row.id, locB.parent, `Theirs ${CANARY_B}`);
      useModel(
        script([
          toolUse([
            { name: "seo_rank_changes", input: { siteId: theirs } },
            { name: "seo_sites_get", input: { siteId: theirs } },
            { name: "reviews_get", input: { id: review.id } },
            { name: "seo_sites_get", input: { workspaceId: org.b } },
          ]),
          say("none"),
        ]),
      );
      const out = await ask(org[who], org.a, "which keywords dropped this week");
      expect(out.tools.every((t) => !t.ok)).toBe(true);
      for (const text of [JSON.stringify(sent[1]!.messages), out.reply]) {
        expect(text).not.toContain("secretkw");
        expect(text).not.toContain("seo19-theirs");
        expect(text).not.toContain(CANARY_B);
      }
      // This client's own site still works for the same person.
      sent.length = 0;
      const mine = await seedRankHistory(org, `seo19-mine-${who}.example`, { "my kw": [[7, 1], [0, 4]] });
      useModel(script([toolUse([{ name: "seo_rank_changes", input: { siteId: mine } }]), say("ok")]));
      const ok = await ask(org[who], org.a, "which keywords dropped this week");
      expect(ok.tools).toEqual([{ name: "seo_rank_changes", ok: true }]);
    });
  }
});
