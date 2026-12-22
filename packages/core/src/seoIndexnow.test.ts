import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql as dsql } from "drizzle-orm";
import { auditLog, createDb, seoSites } from "@opengmb/db";
import type { Actor } from "./actor";
import { executeToolCall } from "./executor";
import { MockGoogleClient } from "./google/mock-client";
import { SEO_INDEXNOW } from "./config/seo";
import { accountDailyCaps } from "./config/platform-limits";
import { utcDayKey } from "./limits/counters";
import { isValidIndexNowKey, setIndexNowDepsForTests, type IndexNowDeps } from "./seo/indexnow/indexnow";
import { codeOf, makeKit } from "./testkit";

// SEO17: IndexNow. The key file check and the engine call are injected: no network.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
const kit = makeKit(db, new MockGoogleClient());
afterEach(() => setIndexNowDepsForTests(null));
afterAll(async () => {
  await kit.deactivateAll();
  await sql.end();
});

type Setup = { siteId: string; domain: string; key: string; created: boolean; files: { host: string; fileName: string; fileUrl: string; fileContent: string }[] };
type HostRes = { host: string; outcome: string; status: number | null; urlCount: number; keyFile: { fileUrl: string; fileContent: string; problem: string } | null; retryAfterSeconds: number | null };
type Submitted = { hosts: HostRes[]; skipped: { url: string; reason: string }[] };
type Posted = { host: string; key: string; urlList: string[] };

/** A fake web: `hosted` maps a key file URL to its text; `engine` answers each post. */
function fake(hosted: Record<string, string>, engine: (b: Posted) => { status: number; retryAfterSeconds: number | null } = () => ({ status: 200, retryAfterSeconds: null })) {
  const posts: Posted[] = [];
  const fetched: string[] = [];
  const deps: IndexNowDeps = {
    fetchKeyFile: async (u) => {
      fetched.push(u);
      return u in hosted ? { ok: true, text: hosted[u]! } : { ok: false, reason: "http_error", status: 404 };
    },
    post: async (b) => {
      posts.push(b as Posted);
      return engine(b as Posted);
    },
  };
  setIndexNowDepsForTests(deps);
  return { posts, fetched };
}
const submit = (org: { manager: Actor; a: string }, urls: string[]) => kit.run<Submitted>(org.manager, "seo.indexnow.submit", { workspaceId: org.a, urls });
async function site(org: { manager: Actor; a: string }, domain: string) {
  const s = await kit.run<{ siteId: string }>(org.manager, "seo.sites.save", { workspaceId: org.a, domain, countryIso: "US" });
  return kit.run<Setup>(org.manager, "seo.indexnow.setup", { siteId: s.siteId });
}
const pages = (host: string, n: number) => Array.from({ length: n }, (_, i) => `https://${host}/page-${i}`);

describe("SEO17 IndexNow", () => {
  it("1. setup makes a valid key once, returns the files to host, and is repeatable", async () => {
    const org = await kit.makeOrg();
    const first = await site(org, "https://www.Bakery-One.example/");
    expect(first.created).toBe(true);
    expect(isValidIndexNowKey(first.key)).toBe(true);
    expect(first.files).toEqual([
      { host: "bakery-one.example", fileName: `${first.key}.txt`, fileUrl: `https://bakery-one.example/${first.key}.txt`, fileContent: first.key },
      { host: "www.bakery-one.example", fileName: `${first.key}.txt`, fileUrl: `https://www.bakery-one.example/${first.key}.txt`, fileContent: first.key },
    ]);
    const again = await kit.run<Setup>(org.manager, "seo.indexnow.setup", { siteId: first.siteId });
    expect(again).toMatchObject({ key: first.key, created: false });
    const audits = await db.select().from(auditLog).where(and(eq(auditLog.orgId, org.orgId), eq(auditLog.action, "seo.indexnow.key_created")));
    expect(audits).toHaveLength(1);
  });

  it("2. DONE-WHEN: 10 URLs of a site with a hosted key file return the engine's status per host", async () => {
    const org = await kit.makeOrg();
    const s = await site(org, "bakery-two.example");
    const apex = pages("bakery-two.example", 6);
    const www = pages("www.bakery-two.example", 4);
    const web = fake(
      { [`https://bakery-two.example/${s.key}.txt`]: `${s.key}\n`, [`https://www.bakery-two.example/${s.key}.txt`]: s.key },
      (b) => (b.host === "bakery-two.example" ? { status: 200, retryAfterSeconds: null } : { status: 202, retryAfterSeconds: null }),
    );
    const out = await submit(org, [...apex, ...www]);
    console.log("IndexNow per-host result:", JSON.stringify(out.hosts.map((h) => ({ host: h.host, urls: h.urlCount, outcome: h.outcome, status: h.status }))));
    expect(out.skipped).toEqual([]);
    expect(out.hosts.map((h) => [h.host, h.urlCount, h.status, h.outcome])).toEqual([
      ["bakery-two.example", 6, 200, "accepted"],
      ["www.bakery-two.example", 4, 202, "pending_validation"],
    ]);
    // one post per host, the documented body, only that host's URLs
    expect(web.posts.map((p) => [p.host, p.key, p.urlList.length])).toEqual([["bakery-two.example", s.key, 6], ["www.bakery-two.example", s.key, 4]]);
    expect(web.posts[0]!.urlList.every((u) => new URL(u).hostname === "bakery-two.example")).toBe(true);
    const [row] = await db.select().from(seoSites).where(eq(seoSites.id, s.siteId));
    expect(row!.indexnowSubmittedAt).not.toBeNull();
    const audits = await db.select().from(auditLog).where(and(eq(auditLog.orgId, org.orgId), eq(auditLog.action, "seo.indexnow.submitted")));
    expect(audits).toHaveLength(1);
  });

  it("3. a key file that is missing or wrong is reported with what to host, and nothing is sent", async () => {
    const org = await kit.makeOrg();
    const s = await site(org, "bakery-three.example");
    const web = fake({ [`https://www.bakery-three.example/${s.key}.txt`]: "some-other-key" });
    const out = await submit(org, [...pages("bakery-three.example", 2), ...pages("www.bakery-three.example", 1)]);
    expect(web.posts).toEqual([]);
    expect(out.hosts.map((h) => [h.host, h.outcome, h.status])).toEqual([["bakery-three.example", "key_not_hosted", null], ["www.bakery-three.example", "key_not_hosted", null]]);
    expect(out.hosts[0]!.keyFile).toMatchObject({ fileUrl: `https://bakery-three.example/${s.key}.txt`, fileContent: s.key });
    expect(out.hosts[0]!.keyFile!.problem).toBe("not_found");
    expect(out.hosts[1]!.keyFile!.problem).toBe("mismatch");
  });

  it("4. only hosts of this workspace's sites are sent; bad addresses are skipped; a site with no key is not sent", async () => {
    const org = await kit.makeOrg();
    const other = await kit.makeOrg();
    const mine = await site(org, "bakery-four.example");
    await site(other, "elsewhere-four.example");
    await kit.run(org.manager, "seo.sites.save", { workspaceId: org.a, domain: "nokey-four.example", countryIso: "US" });
    const web = fake({ [`https://bakery-four.example/${mine.key}.txt`]: mine.key });
    const out = await submit(org, ["https://bakery-four.example/a", "https://bakery-four.example/a", "https://evil.example/x", "https://elsewhere-four.example/y", "ftp://bakery-four.example/z", "not a url", "https://nokey-four.example/q"]);
    expect(out.hosts.map((h) => [h.host, h.outcome, h.urlCount])).toEqual([["bakery-four.example", "accepted", 1], ["nokey-four.example", "not_set_up", 1]]);
    expect(out.skipped.map((s) => s.reason).sort()).toEqual(["invalid_url", "not_http", "not_your_site", "not_your_site"]);
    expect(web.posts).toHaveLength(1);
    expect(web.fetched.every((u) => u.includes("bakery-four.example"))).toBe(true);
  });

  it("5. engine answers 403, 422, 429 (with Retry-After) and a network failure map to plain outcomes", async () => {
    const answers: [number | null, string][] = [[403, "key_rejected"], [422, "urls_rejected"], [429, "rate_limited"], [400, "bad_request"], [null, "failed"]];
    for (const [status, outcome] of answers) {
      const org = await kit.makeOrg();
      const s = await site(org, `engine-${status}.example`);
      setIndexNowDepsForTests({
        fetchKeyFile: async () => ({ ok: true, text: s.key }),
        post: async () => (status === null ? { status: null, error: "network" } : { status, retryAfterSeconds: status === 429 ? 120 : null }),
      });
      const out = await submit(org, pages(`engine-${status}.example`, 1));
      expect(out.hosts[0]).toMatchObject({ status, outcome, retryAfterSeconds: status === 429 ? 120 : null });
    }
  });

  it("6. the same site is sent once per minute", async () => {
    const org = await kit.makeOrg();
    const s = await site(org, "bakery-six.example");
    const web = fake({ [`https://bakery-six.example/${s.key}.txt`]: s.key });
    expect((await submit(org, pages("bakery-six.example", 1))).hosts[0]!.outcome).toBe("accepted");
    expect((await submit(org, pages("bakery-six.example", 1))).hosts[0]).toMatchObject({ outcome: "too_soon", status: null });
    expect(web.posts).toHaveLength(1);
    await db.update(seoSites).set({ indexnowSubmittedAt: new Date(Date.now() - (SEO_INDEXNOW.minSecondsBetweenSubmits + 5) * 1000) }).where(eq(seoSites.id, s.siteId));
    expect((await submit(org, pages("bakery-six.example", 1))).hosts[0]!.outcome).toBe("accepted");
  });

  it("7a. an API token only gets a proposal with a preview; nothing is posted", async () => {
    const org = await kit.makeOrg();
    const s = await site(org, "bakery-token.example");
    const web = fake({ [`https://bakery-token.example/${s.key}.txt`]: s.key });
    const made = (await kit.run<{ apiToken: { id: string } }>(org.owner, "apiTokens.create", { name: "seo17" })).apiToken;
    const agent: Actor = { ...org.owner, surface: "mcp", actorType: "api_token", apiTokenId: made.id, scopes: ["read", "write"] };
    const input = { workspaceId: org.a, urls: ["https://bakery-token.example/a"] };
    const out = (await executeToolCall(db, agent, "seo.indexnow.submit", input)) as { proposalId?: string; preview?: { summary: string } };
    expect(out.proposalId).toBeTruthy();
    expect(out.preview?.summary).toMatch(/1 web addresses on 1 host/);
    expect(web.posts).toEqual([]);
  });

  it("7b. at most maxHostsPerCall hosts are sent; the rest are skipped", async () => {
    const org = await kit.makeOrg();
    const rows = Array.from({ length: SEO_INDEXNOW.maxHostsPerCall + 2 }, (_, i) => ({ orgId: org.orgId, workspaceId: org.a, domain: `many${i}.example`, countryIso: "US", languageCode: "en", indexnowKey: `key${i}abcdefgh` }));
    await db.insert(seoSites).values(rows);
    const web = fake(Object.fromEntries(rows.map((r) => [`https://${r.domain}/${r.indexnowKey}.txt`, r.indexnowKey])));
    const out = await submit(org, rows.map((r) => `https://${r.domain}/p`));
    expect(web.posts).toHaveLength(SEO_INDEXNOW.maxHostsPerCall);
    expect(out.hosts).toHaveLength(SEO_INDEXNOW.maxHostsPerCall);
    expect(out.skipped.map((x) => x.reason)).toEqual(["too_many_hosts", "too_many_hosts"]);
  });

  it("6b. inside the window nothing is fetched; a call where nothing could be sent gives the claim back", async () => {
    const org = await kit.makeOrg();
    const s = await site(org, "bakery-claim.example");
    const web = fake({});
    // Key file not hosted: no post, and the claim is released so a retry is not blocked.
    expect((await submit(org, pages("bakery-claim.example", 1))).hosts[0]!.outcome).toBe("key_not_hosted");
    expect((await db.select().from(seoSites).where(eq(seoSites.id, s.siteId)))[0]!.indexnowSubmittedAt).toBeNull();
    const web2 = fake({ [`https://bakery-claim.example/${s.key}.txt`]: s.key });
    expect((await submit(org, pages("bakery-claim.example", 1))).hosts[0]!.outcome).toBe("accepted");
    // Now inside the window: refused without a fetch.
    web2.fetched.length = 0;
    expect((await submit(org, pages("bakery-claim.example", 1))).hosts[0]!.outcome).toBe("too_soon");
    expect(web2.fetched).toEqual([]);
    expect(web.posts).toEqual([]);
  });

  it("6c. a daily limit on key file checks refuses the call and leaves no claim", async () => {
    const org = await kit.makeOrg();
    const s = await site(org, "bakery-quota.example");
    fake({ [`https://bakery-quota.example/${s.key}.txt`]: s.key });
    const cap = accountDailyCaps().indexnow_check;
    await db.execute(dsql`insert into limit_counters (scope, kind, period, count) values (${org.orgId}, 'daily:indexnow_check', ${utcDayKey(new Date())}, ${cap})`);
    expect(await codeOf(submit(org, pages("bakery-quota.example", 1)))).toBe("RATE_LIMITED");
    expect((await db.select().from(seoSites).where(eq(seoSites.id, s.siteId)))[0]!.indexnowSubmittedAt).toBeNull();
  });

  it("6e. the daily count charges only hosts that were checked: one lost to the deadline is given back", async () => {
    const org = await kit.makeOrg();
    const a = await site(org, "bakery-count-a.example");
    const b = await site(org, "bakery-count-b.example");
    const hosted = { [`https://bakery-count-a.example/${a.key}.txt`]: a.key, [`https://bakery-count-b.example/${b.key}.txt`]: b.key };
    const web = fake(hosted);
    const realNow = Date.now();
    let late = false;
    const inner = web.fetched;
    setIndexNowDepsForTests({
      fetchKeyFile: async (u) => {
        inner.push(u);
        late = true; // after the first key file check the call is past its deadline
        return { ok: true, text: hosted[u]! };
      },
      post: async () => ({ status: 200, retryAfterSeconds: null }),
    });
    const spy = vi.spyOn(Date, "now").mockImplementation(() => (late ? realNow + SEO_INDEXNOW.deadlineMs + 1000 : realNow));
    const out = await submit(org, [...pages("bakery-count-a.example", 1), ...pages("bakery-count-b.example", 1)]);
    spy.mockRestore();
    expect(out.hosts.map((h) => h.outcome)).toEqual(["accepted", "too_slow"]);
    const [row] = await db.execute(dsql`select count from limit_counters where scope = ${org.orgId} and kind = 'daily:indexnow_check' and period = ${utcDayKey(new Date())}`) as unknown as { count: number }[];
    expect(Number(row!.count)).toBe(1);
  });

  it("6d. addresses with a login, another port or a #fragment; siteId scopes to one site", async () => {
    const org = await kit.makeOrg();
    const a = await site(org, "bakery-scope-a.example");
    const b = await site(org, "bakery-scope-b.example");
    const web = fake({ [`https://bakery-scope-a.example/${a.key}.txt`]: a.key, [`https://bakery-scope-b.example/${b.key}.txt`]: b.key });
    const out = await kit.run<Submitted>(org.manager, "seo.indexnow.submit", {
      workspaceId: org.a,
      siteId: a.siteId,
      urls: ["https://bakery-scope-a.example/x#top", "https://bakery-scope-a.example/x#bottom", "https://u:p@bakery-scope-a.example/y", "https://bakery-scope-a.example:8443/z", "https://bakery-scope-b.example/w"],
    });
    expect(out.hosts.map((h) => [h.host, h.urlCount])).toEqual([["bakery-scope-a.example", 1]]);
    expect(out.skipped.map((x) => x.reason).sort()).toEqual(["not_allowed", "not_allowed", "not_your_site"]);
    expect(web.posts[0]!.urlList).toEqual(["https://bakery-scope-a.example/x"]);
  });

  it("7. input limits, permission and tenancy", async () => {
    const org = await kit.makeOrg();
    const other = await kit.makeOrg();
    const s = await site(org, "bakery-seven.example");
    expect(await codeOf(kit.run(org.manager, "seo.indexnow.submit", { workspaceId: org.a, urls: [] }))).toBe("INVALID_INPUT");
    expect(await codeOf(kit.run(org.manager, "seo.indexnow.submit", { workspaceId: org.a, urls: pages("bakery-seven.example", SEO_INDEXNOW.maxUrlsPerPost + 1) }))).toBe("INVALID_INPUT");
    expect(await codeOf(kit.run(other.manager, "seo.indexnow.setup", { siteId: s.siteId }))).toBe("NOT_FOUND");
    expect(await codeOf(kit.run(other.manager, "seo.indexnow.submit", { workspaceId: org.a, urls: ["https://bakery-seven.example/"] }))).not.toBeNull();
  });
});
