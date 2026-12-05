import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { seoDomainSnapshots, seoRuns, seoSiteCompetitors } from "@opengmb/db";
import { SEO_COMPETITORS } from "../config/seo";
import { CoreError } from "../errors";
import { orgDfsMode } from "../geogrid/drivers/source";
import { enqueueJob, queueReady } from "../jobs";
import { defineAction } from "../registry";
import { gapCacheKey, gapEstimateUsd, suggestCacheKey, suggestEstimateUsd } from "../seo/runs/estimate";
import { findCached } from "../seo/runs/find-cached";
import { SEO_COMPETITOR_QUEUE } from "../seo/runs/run";
import { priceLine, priceOf, priceOut, reserveSpend } from "../seo/runs/shared";
import { isSubdomainOf, normalizeSiteDomain } from "../seo/sites/domain";
import { loadSite } from "./seoSites";

const domains = z.array(z.string().trim().min(1).max(300)).max(SEO_COMPETITORS.maxPerSite);

export const seoCompetitorsUpdate = defineAction({
  name: "seo.competitors.update",
  description:
    "Add or remove competitor websites of a saved site (websites that rank in Google search for the same keywords; not the Business Profile competitors of geogrid.competitors). Give siteId and add and/or remove, each a list of up to 5 web addresses or domains (the www prefix, path and port are dropped, subdomains are kept). A site can have at most 5. Adding a domain that is already listed, or removing one that is not, is ignored; the site's own domain and its subdomains are refused. Free: it does not run a check (seo.competitors.run does). A changed list is a new keyword gap check at full price; going back to a list checked in the last 7 days shows that stored result for free. Needs geogrid:manage (owner, admin, manager).",
  input: z.object({ siteId: z.uuid(), add: domains.optional(), remove: domains.optional() }),
  output: z.object({ competitors: z.array(z.string()), added: z.number(), removed: z.number() }),
  permission: "geogrid:manage",
  kind: "write",
  async handler({ tx, actor, audit }, input) {
    if (!input.add?.length && !input.remove?.length) throw new CoreError("INVALID_INPUT", "Give at least one website to add or remove");
    const site = await loadSite(tx, actor, input.siteId, "geogrid:manage");
    const norm = (list: string[]) => {
      const out = new Set<string>();
      for (const raw of list) {
        const d = normalizeSiteDomain(raw);
        if (!d.ok) throw new CoreError("INVALID_INPUT", `${raw}: ${d.reason}`);
        out.add(d.domain);
      }
      return [...out];
    };
    const add = norm(input.add ?? []);
    const remove = norm(input.remove ?? []);
    if (add.includes(site.domain)) throw new CoreError("INVALID_INPUT", "That is this site itself");
    const sub = add.find((d) => isSubdomainOf(d, site.domain));
    if (sub) throw new CoreError("INVALID_INPUT", `${sub} is a part of this site (${site.domain}), not a competitor`);
    // One edit at a time per site, so the limit of 5 cannot be raced past.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('seo.competitors.list:' || ${site.id}))`);
    const before = (await tx.select({ domain: seoSiteCompetitors.domain }).from(seoSiteCompetitors).where(and(eq(seoSiteCompetitors.siteId, site.id), eq(seoSiteCompetitors.orgId, actor.orgId)))).map((r) => r.domain);
    const toRemove = remove.filter((d) => before.includes(d));
    const toAdd = add.filter((d) => !before.includes(d) || toRemove.includes(d));
    const after = [...before.filter((d) => !toRemove.includes(d)), ...toAdd.filter((d) => !before.includes(d) || toRemove.includes(d))];
    const finalSet = [...new Set(after)];
    if (finalSet.length > SEO_COMPETITORS.maxPerSite) throw new CoreError("INVALID_INPUT", `A site can have at most ${SEO_COMPETITORS.maxPerSite} competitor websites`);
    for (const d of toRemove) await tx.delete(seoSiteCompetitors).where(and(eq(seoSiteCompetitors.siteId, site.id), eq(seoSiteCompetitors.orgId, actor.orgId), eq(seoSiteCompetitors.domain, d)));
    const fresh = finalSet.filter((d) => !before.includes(d) || toRemove.includes(d));
    if (fresh.length) {
      // `suggested` when the domain is in the site's latest suggestions (any data source), else typed.
      const [snap] = await tx
        .select({ payload: seoDomainSnapshots.payload })
        .from(seoDomainSnapshots)
        .where(and(eq(seoDomainSnapshots.orgId, actor.orgId), eq(seoDomainSnapshots.workspaceId, site.workspaceId), eq(seoDomainSnapshots.kind, "competitor_suggestions"), eq(seoDomainSnapshots.domain, site.domain), eq(seoDomainSnapshots.countryIso, site.countryIso), eq(seoDomainSnapshots.languageCode, site.languageCode)))
        .orderBy(desc(seoDomainSnapshots.createdAt))
        .limit(1);
      const suggested = new Set(((snap?.payload as { items?: { domain?: unknown }[] } | undefined)?.items ?? []).map((i) => i.domain).filter((x): x is string => typeof x === "string"));
      await tx.insert(seoSiteCompetitors).values(fresh.map((domain) => ({ orgId: actor.orgId, workspaceId: site.workspaceId, siteId: site.id, domain, source: suggested.has(domain) ? ("suggested" as const) : ("typed" as const), createdBy: actor.userId })));
    }
    const addedN = fresh.length;
    await audit({ action: "seo.competitors.updated", entityType: "workspace", entityId: site.workspaceId, before: { siteId: site.id, competitors: [...before].sort() }, after: { siteId: site.id, competitors: [...finalSet].sort() } });
    return { competitors: [...finalSet].sort(), added: addedN, removed: toRemove.length };
  },
});

const runStatus = z.enum(["queued", "running", "done", "failed"]);

export const seoCompetitorsRun = defineAction({
  name: "seo.competitors.run",
  description:
    "Find or check competitor websites of a saved site with Google data from DataForSEO (these are websites that rank for the same keywords, not the Business Profile competitors of geogrid.competitors). kind suggest: up to 10 websites that rank for the same keywords as the site, with shared keywords, average position and estimated visits. kind gap: the keyword gap against the site's current competitor websites (at most 5), meaning keywords where at least one competitor is in Google's top 10 and the site is not, with monthly searches, difficulty, each competitor's position and the site's own position when it is 11 to 100. Costs DataForSEO credit, charged to the organization's credit with its markup: maxChargeUsd is required and the call is refused when the current price is higher, so pass the price from seo.sites.get (view competitors, quote). With the organization's own DataForSEO key OpenGMB charges nothing (maxChargeUsd 0 is enough). The same check within 7 days (24 hours when partial) returns the stored one at no cost; a changed competitor list is a new check at full price. Results arrive asynchronously and are read with seo.sites.get (view competitors). Needs geogrid:manage (owner, admin, manager).",
  input: z.object({ siteId: z.uuid(), kind: z.enum(["suggest", "gap"]), maxChargeUsd: z.number().min(0) }),
  output: z.object({ runId: z.string(), status: runStatus, cached: z.boolean(), chargedUsd: z.number() }),
  permission: "geogrid:manage",
  kind: "write",
  async preview(ctx, input) {
    const got = (await ctx.read("seo.sites.get", { siteId: input.siteId, view: "competitors" })) as { site: { domain: string; countryIso: string } | null; competitors: { list: { domain: string }[]; suggestions: { quote: z.output<typeof priceOut> | null }; gap: { quote: z.output<typeof priceOut> | null } } | null };
    const what = input.kind === "suggest" ? "suggestions" : `keyword gap against ${(got.competitors?.list ?? []).map((c) => c.domain).join(", ") || "no competitor websites yet"}`;
    const e = input.kind === "suggest" ? got.competitors?.suggestions.quote : got.competitors?.gap.quote;
    return { summary: `Competitor websites of ${got.site?.domain ?? ""} (${got.site?.countryIso ?? ""}), ${what}: ${e ? priceLine(e, input.maxChargeUsd) : "price not shown to your role"}`, diff: e ?? null };
  },
  async handler({ tx, db, actor, audit }, input) {
    const site = await loadSite(tx, actor, input.siteId, "geogrid:manage");
    const gap = input.kind === "gap";
    const set = gap
      ? (await tx.select({ domain: seoSiteCompetitors.domain }).from(seoSiteCompetitors).where(and(eq(seoSiteCompetitors.siteId, site.id), eq(seoSiteCompetitors.orgId, actor.orgId))).orderBy(seoSiteCompetitors.domain)).map((r) => r.domain)
      : [];
    if (gap && set.length === 0) throw new CoreError("INVALID_INPUT", "Add at least one competitor website first");
    const runKind = gap ? ("keyword_gap" as const) : ("competitor_suggest" as const);
    const { byo, source } = await orgDfsMode(tx, actor.orgId);
    const now = new Date();
    const key = gap ? gapCacheKey({ ...site, competitors: set }) : suggestCacheKey(site);
    let cached = await findCached(tx, actor.orgId, key, now, source, runKind);
    if (!cached) {
      // Two identical requests at once: the second waits here, then finds the first one's run and reuses it.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${gap ? "seo.gap:" : "seo.competitors:"} || ${key}))`);
      cached = await findCached(tx, actor.orgId, key, now, source, runKind);
    }
    if (cached) {
      await audit({ action: "seo.competitors.reopened", entityType: "workspace", entityId: site.workspaceId, before: null, after: { runId: cached.id, siteId: site.id, kind: input.kind } });
      return { runId: cached.id, status: cached.status, cached: true, chargedUsd: 0 };
    }
    // Only a worker that knows these run kinds creates this queue: until it does, nothing is reserved or charged.
    if (!(await queueReady(tx, SEO_COMPETITOR_QUEUE))) throw new CoreError("RATE_LIMITED", "Competitor website checks are starting up. Try again in a few minutes.");

    const { providerUsd, chargedUsd } = await priceOf(tx, actor.orgId, gap ? gapEstimateUsd(set.length) : suggestEstimateUsd(), byo);
    if (chargedUsd > input.maxChargeUsd + 1e-9) throw new CoreError("INVALID_INPUT", `The price is now $${chargedUsd.toFixed(2)}. Check the estimate and try again.`);
    const spendId = await reserveSpend(tx, db, actor, { source, byo, chargedUsd, providerUsd, kind: gap ? "seo_gap" : "seo_competitors", now });
    const [run] = await tx
      .insert(seoRuns)
      .values({
        orgId: actor.orgId,
        workspaceId: site.workspaceId,
        locationId: site.locationId,
        siteId: site.id,
        kind: runKind,
        countryIso: site.countryIso,
        languageCode: site.languageCode,
        targetDomain: site.domain,
        cacheKey: key,
        dataSource: source,
        byo,
        status: "queued",
        estimateChargeUsd: chargedUsd.toFixed(4),
        providerEstimateUsd: providerUsd.toFixed(6),
        spendId,
        // The competitor set is frozen here; the job never reads the live list (a competitor removed mid-run must not strand it).
        result: gap ? { competitors: set } : {},
        createdBy: actor.userId,
      })
      .returning({ id: seoRuns.id });
    await enqueueJob(tx, SEO_COMPETITOR_QUEUE, { runId: run!.id });
    await audit({ action: "seo.competitors.checked", entityType: "workspace", entityId: site.workspaceId, before: null, after: { siteId: site.id, kind: input.kind, competitors: set, estimateChargeUsd: chargedUsd } });
    return { runId: run!.id, status: "queued" as const, cached: false, chargedUsd: source === "live" && !byo ? chargedUsd : 0 };
  },
});
