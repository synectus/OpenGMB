import { and, eq, isNull } from "drizzle-orm";
import { CoreError } from "../errors";
import { z } from "zod";
import { seoSites } from "@opengmb/db";
import { SEO_INDEXNOW } from "../config/seo";
import { defineAction } from "../registry";
import { loadWorkspace } from "../seo/runs/shared";
import { useAccountDaily } from "../limits/counters";
import { checkKeyFile, groupUrls, hostsOfSite, indexNowDeps, keyFileFor, newIndexNowKey, outcomeOf, type Outcome } from "../seo/indexnow/indexnow";
import { loadSite } from "./seoSites";

const fileOut = z.object({ host: z.string(), fileName: z.string(), fileUrl: z.string(), fileContent: z.string() });

export const seoIndexnowSetup = defineAction({
  name: "seo.indexnow.setup",
  description:
    "Get the IndexNow key of a saved website (site), creating it the first time. IndexNow tells Google-independent search engines (Bing, Yandex, Seznam, Naver and others) that pages changed. The customer must host a text file on their own website: for each host (the domain and its www form) the result gives the file name, the web address it must answer at and its content, which is only the key. Free, and it sends nothing to a search engine. Calling it again returns the same key. Needs geogrid:manage (owner, admin, manager).",
  input: z.object({ siteId: z.uuid() }),
  output: z.object({ siteId: z.string(), domain: z.string(), key: z.string(), created: z.boolean(), files: z.array(fileOut) }),
  permission: "geogrid:manage",
  kind: "write",
  async handler({ tx, actor, audit }, input) {
    const site = await loadSite(tx, actor, input.siteId, "geogrid:manage");
    let key = site.indexnowKey;
    const created = !key;
    if (!key) {
      key = newIndexNowKey();
      // A concurrent first call keeps the key that got there first.
      const [row] = await tx.update(seoSites).set({ indexnowKey: key, updatedAt: new Date() }).where(and(eq(seoSites.id, site.id), isNull(seoSites.indexnowKey))).returning({ k: seoSites.indexnowKey });
      if (!row) key = (await tx.select({ k: seoSites.indexnowKey }).from(seoSites).where(eq(seoSites.id, site.id)))[0]!.k!;
    }
    // A write action always leaves an audit row, so a repeat call is recorded too.
    await audit({ action: created ? "seo.indexnow.key_created" : "seo.indexnow.key_shown", entityType: "workspace", entityId: site.workspaceId, before: null, after: { siteId: site.id, domain: site.domain } });
    return { siteId: site.id, domain: site.domain, key, created, files: hostsOfSite(site.domain).map((host) => ({ host, ...keyFileFor(host, key!) })) };
  },
});

const PROBLEMS = ["not_found", "not_text", "mismatch", "unreachable"] as const;
const hostResultOut = z.object({
  host: z.string(),
  siteId: z.string(),
  urlCount: z.number(),
  outcome: z.enum(["accepted", "pending_validation", "key_not_hosted", "key_rejected", "bad_request", "urls_rejected", "rate_limited", "failed", "not_set_up", "too_soon", "too_slow"]),
  /** The search engine's HTTP status; null when nothing was sent. */
  status: z.number().nullable(),
  message: z.string(),
  /** For key_not_hosted: what to host, and a code for why the check failed (not_found, not_text, mismatch, unreachable). */
  keyFile: z.object({ fileName: z.string(), fileUrl: z.string(), fileContent: z.string(), problem: z.enum(PROBLEMS) }).nullable(),
  retryAfterSeconds: z.number().nullable(),
});
type HostResult = z.output<typeof hostResultOut>;
type SkipReason = "invalid_url" | "not_http" | "not_allowed" | "not_your_site" | "too_many_hosts";

const MESSAGES: Record<Outcome | "not_set_up" | "too_soon" | "too_slow", string> = {
  accepted: "Received by IndexNow (200). That means received, not indexed; the search engines decide when to crawl.",
  pending_validation: "Received by IndexNow (202); the key check is still pending on their side.",
  key_not_hosted: "Not sent: the key file is not on the website yet.",
  key_rejected: "IndexNow refused the key (403): it could not find the key file or the key inside it.",
  bad_request: "IndexNow refused the request format (400).",
  urls_rejected: "IndexNow refused the web addresses (422): they do not belong to the host, or the key does not match.",
  rate_limited: "IndexNow is rate limiting this site (429). Wait before submitting again.",
  failed: "IndexNow could not be reached or answered with an unexpected status.",
  not_set_up: "Not sent: this website has no IndexNow key yet. Run seo.indexnow.setup and host the key file first.",
  too_soon: `Not sent: this website was submitted less than ${SEO_INDEXNOW.minSecondsBetweenSubmits} seconds ago. Wait, and send only pages that changed.`,
  too_slow: "Not sent: this call ran out of time before reaching this host. Send it again.",
};

export const seoIndexnowSubmit = defineAction({
  name: "seo.indexnow.submit",
  description:
    "Tell search engines that web pages of a client's saved websites (sites) were added, changed or removed, using IndexNow (https://www.indexnow.org). Give the workspace and up to 10,000 page web addresses (http or https, no login in the address, default port); add siteId to accept only addresses of that one site. Addresses are grouped by host; every host must be the domain (or its www form) of a site saved in this workspace, anything else is skipped. Before sending, OpenGMB loads https://<host>/<key>.txt and checks it holds exactly the site's key (create the key and read what to host with seo.indexnow.setup); if not, that host is not sent and the result says what to host. One request per host goes to api.indexnow.org, which shares it with all IndexNow search engines (Bing, Yandex and others; Google does not use IndexNow). Returns the engine's HTTP status per host: 200 received, 202 received with key check pending, 403 key not found, 422 addresses not of the host, 429 rate limited. Received does not mean indexed. At most 5 hosts per call (the rest are skipped, send them in another call) and about 25 seconds in all. Submit only pages that changed; the same website is accepted once per minute, unless nothing could be sent (then retry at once), and a key file check counts toward a daily limit per account. Free, no credit. Sends data to an outside service. Needs geogrid:manage (owner, admin, manager).",
  input: z.object({ workspaceId: z.uuid(), siteId: z.uuid().optional(), urls: z.array(z.string().trim().min(1).max(2048)).min(1).max(SEO_INDEXNOW.maxUrlsPerPost) }),
  output: z.object({ hosts: z.array(hostResultOut), skipped: z.array(z.object({ url: z.string(), reason: z.enum(["invalid_url", "not_http", "not_allowed", "not_your_site", "too_many_hosts"]) })) }),
  permission: "geogrid:manage",
  kind: "write",
  async preview(_ctx, input) {
    const hosts = new Set(groupUrls(input.urls).byHost.keys());
    return { summary: `Send ${input.urls.length} web addresses on ${hosts.size} host(s) to IndexNow (${[...hosts].slice(0, 5).join(", ")}). Nothing is sent until a person does this in OpenGMB.`, diff: null };
  },
  /**
   * Three steps so no network call waits inside a transaction that holds a row lock:
   * 1. a short transaction of its own (ctx.db) checks the rate window, counts the key file checks against the daily limit and claims the sites;
   * 2. the key file checks and the posts run with no transaction of ours, inside an overall deadline;
   * 3. a claim on a site where nothing was sent is released (so the person can host the file and retry at once), then the audit row is written.
   * The action's own transaction (ctx.tx) only reads the workspace and writes the audit row; it holds no row lock while the network is used.
   */
  async handler({ tx, db, actor, audit }, input) {
    await loadWorkspace(tx, actor, input.workspaceId, "geogrid:manage");
    const only = input.siteId ? await loadSite(tx, actor, input.siteId, "geogrid:manage") : null;
    if (only && only.workspaceId !== input.workspaceId) throw new CoreError("NOT_FOUND", "Site not found");
    const sites = only ? [only] : await tx.select().from(seoSites).where(and(eq(seoSites.orgId, actor.orgId), eq(seoSites.workspaceId, input.workspaceId)));
    const siteOfHost = new Map(sites.flatMap((s) => hostsOfSite(s.domain).map((h) => [h, s] as const)));
    const { byHost, refused } = groupUrls(input.urls);
    const skipped: { url: string; reason: SkipReason }[] = [...refused];
    const results = new Map<string, HostResult>();
    const todo: { host: string; urls: string[]; site: (typeof sites)[number]; key: string }[] = [];
    const windowMs = SEO_INDEXNOW.minSecondsBetweenSubmits * 1000;
    for (const [host, urls] of byHost) {
      const site = siteOfHost.get(host);
      if (!site) {
        skipped.push(...urls.map((url) => ({ url, reason: "not_your_site" as const })));
        continue;
      }
      if (results.size + todo.length >= SEO_INDEXNOW.maxHostsPerCall) {
        skipped.push(...urls.map((url) => ({ url, reason: "too_many_hosts" as const })));
        continue;
      }
      const base = { host, siteId: site.id, urlCount: urls.length, status: null, keyFile: null, retryAfterSeconds: null };
      const stop = (outcome: "not_set_up" | "too_soon") => results.set(host, { ...base, outcome, message: MESSAGES[outcome] });
      if (!site.indexnowKey) stop("not_set_up");
      // Inside the window: no fetch at all (the conditional update below is the real lock; this only saves the request).
      else if (site.indexnowSubmittedAt && Date.now() - site.indexnowSubmittedAt.getTime() < windowMs) stop("too_soon");
      else todo.push({ host, urls, site, key: site.indexnowKey });
    }

    // Step 1: claim. A refusal (daily limit) throws and rolls the claim back with it.
    const claims = new Map<string, { previous: Date | null; at: Date }>();
    if (todo.length > 0) {
      await db.transaction(async (t) => {
        const now = new Date();
        for (const siteId of new Set(todo.map((x) => x.site.id))) {
          const [row] = await t.select({ at: seoSites.indexnowSubmittedAt }).from(seoSites).where(eq(seoSites.id, siteId)).for("update");
          if (row?.at && now.getTime() - row.at.getTime() < windowMs) continue;
          await t.update(seoSites).set({ indexnowSubmittedAt: now }).where(eq(seoSites.id, siteId));
          claims.set(siteId, { previous: row?.at ?? null, at: now });
        }
        // Only hosts of sites we claimed can be checked: a host that lost the claim race is not charged. A refusal rolls the claims back.
        const checkable = todo.filter((x) => claims.has(x.site.id)).length;
        if (checkable > 0) await useAccountDaily(t, actor.orgId, "indexnow_check", checkable);
      });
    }

    // Step 2: the network, no transaction of ours.
    const d = indexNowDeps();
    const deadline = Date.now() + SEO_INDEXNOW.deadlineMs;
    const sentFor = new Set<string>();
    for (const { host, urls, site, key } of todo) {
      const base = { host, siteId: site.id, urlCount: urls.length, status: null, keyFile: null, retryAfterSeconds: null };
      if (!claims.has(site.id)) {
        results.set(host, { ...base, outcome: "too_soon", message: MESSAGES.too_soon });
        continue;
      }
      if (Date.now() >= deadline) {
        results.set(host, { ...base, outcome: "too_slow", message: MESSAGES.too_slow });
        continue;
      }
      const file = keyFileFor(host, key);
      const check = await checkKeyFile(host, key, d);
      if (!check.ok) {
        results.set(host, { ...base, outcome: "key_not_hosted", message: MESSAGES.key_not_hosted, keyFile: { fileName: file.fileName, fileUrl: file.fileUrl, fileContent: file.fileContent, problem: check.reason } });
        continue;
      }
      const r = await d.post({ host, key, urlList: urls });
      sentFor.add(site.id);
      const outcome = outcomeOf(r.status);
      results.set(host, { ...base, outcome, status: r.status, message: MESSAGES[outcome], retryAfterSeconds: r.status === null ? null : r.retryAfterSeconds });
    }

    // A host not reached before the deadline was never checked: give its daily count back.
    const unchecked = [...results.values()].filter((r) => r.outcome === "too_slow").length;
    if (unchecked > 0) await useAccountDaily(db, actor.orgId, "indexnow_check", -unchecked);

    // Step 3: a site where nothing was posted gets its previous time back (only if nobody else claimed it since).
    for (const [siteId, c] of claims) {
      if (sentFor.has(siteId)) continue;
      await db.update(seoSites).set({ indexnowSubmittedAt: c.previous }).where(and(eq(seoSites.id, siteId), eq(seoSites.indexnowSubmittedAt, c.at)));
    }
    const hosts = [...byHost.keys()].flatMap((h) => (results.has(h) ? [results.get(h)!] : []));
    await audit({
      action: "seo.indexnow.submitted",
      entityType: "workspace",
      entityId: input.workspaceId,
      before: null,
      after: { hosts: hosts.map((h) => ({ host: h.host, urlCount: h.urlCount, outcome: h.outcome, status: h.status })), skipped: skipped.length },
    });
    return { hosts, skipped };
  },
});
