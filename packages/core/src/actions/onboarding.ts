import { and, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { aiUsage, auditLog, organizations, reviewReplies, users, workspaces, type Tx } from "@opengmb/db";
import { AccessError, authorize } from "../actor";
import { aiEnabledForOrg } from "../ai/switch";
import { aiEnvFresh, getAiModel } from "../ai/model";
import { retryFailure } from "../ai/draft";
import type { DraftPurpose } from "../ai/voice";
import { FIRST_DRAFT } from "../config/first-draft";
import { CoreError } from "../errors";
import { ACCOUNT_KINDS } from "../owner-mode";
import { defineAction } from "../registry";
import { newestReviewNeedingReply } from "../reviews/first-draft";
import { getReviewRow } from "../reviews/queries";
import { draftForReview, loadReview } from "./aiReplies";
import { reviewRepliesCreateDraft } from "./reviewReplies";

const DRAFT_PURPOSES_USED: DraftPurpose[] = ["reply", "post", "description", "service_description"];
/**
 * FX10: any reply row in any state, or any AI draft (a usage row), for the whole organization.
 * ai_usage has no index that leads with org_id, but every row carries a NOT NULL workspace_id and the table is indexed
 * on (workspace_id, created_at), so the usage rows are found through the organization's workspaces (no migration).
 */
async function everDrafted(tx: Tx, orgId: string): Promise<boolean> {
  const [r] = await tx.select({ id: reviewReplies.id }).from(reviewReplies).where(eq(reviewReplies.orgId, orgId)).limit(1);
  if (r) return true;
  const [u] = await tx
    .select({ id: aiUsage.id })
    .from(aiUsage)
    .where(and(inArray(aiUsage.workspaceId, tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.orgId, orgId))), inArray(aiUsage.purpose, DRAFT_PURPOSES_USED)))
    .limit(1);
  return !!u;
}

export const onboardingGet = defineAction({
  name: "onboarding.get",
  description:
    "Whether the first-run checklist facts stored on the organization are set: healthReportSeen (someone opened a location's health report) and dismissed (an owner or admin hid the checklist), accountKind (own_business or agency: the answer given at sign-up, null for an account that never answered). firstDraft is the state of the one free first reply draft (onboarding.firstDraft): used, the review it is for (the newest one that needs a reply while unused), replyStatus (the latest reply on that review, null before the click or after a guardrail blocked it) and aiReady (an AI key is set and the account's AI switch is on). Reading it never calls the AI.",
  input: z.object({}),
  output: z.object({
    healthReportSeen: z.boolean(),
    dismissed: z.boolean(),
    accountKind: z.enum(ACCOUNT_KINDS).nullable(),
    firstDraft: z.object({
      used: z.boolean(),
      reviewId: z.string().nullable(),
      replyStatus: z.string().nullable(),
      aiReady: z.boolean(),
      /** The organization has ever had a reply in any state or an AI draft (reply, post or description). Then Home no longer offers the free first draft. */
      everDrafted: z.boolean(),
    }),
  }),
  permission: "location:read",
  kind: "read",
  async handler({ tx, actor }) {
    const [o] = await tx
      .select({ seen: organizations.healthReportSeenAt, dismissed: organizations.setupDismissedAt, first: organizations.firstDraftReviewId, kind: organizations.accountKind })
      .from(organizations)
      .where(eq(organizations.id, actor.orgId));
    const used = o?.first != null;
    // A stored review id is only handed to someone who can see that review (a member limited to other clients gets none).
    const stored = used && o!.first && (await getReviewRow(tx, actor, o!.first)) ? o!.first : null;
    const reviewId = used ? stored : await newestReviewNeedingReply(tx, actor);
    let replyStatus: string | null = null;
    if (used && reviewId) {
      const [r] = await tx
        .select({ status: reviewReplies.status })
        .from(reviewReplies)
        .where(eq(reviewReplies.reviewId, reviewId))
        .orderBy(desc(reviewReplies.revision))
        .limit(1);
      replyStatus = r?.status ?? null;
    }
    const aiReady = getAiModel(await aiEnvFresh()) !== null && (await aiEnabledForOrg(tx, actor.orgId));
    return {
      healthReportSeen: o?.seen != null,
      dismissed: o?.dismissed != null,
      accountKind: o?.kind ?? null,
      firstDraft: { used, reviewId: reviewId ?? null, replyStatus, aiReady, everDrafted: used || (await everDrafted(tx, actor.orgId)) },
    };
  },
});

export const onboardingUpdate = defineAction({
  name: "onboarding.update",
  description:
    "Keep the first-run checklist on Home honest. healthReportSeen true records that someone opened a location's health report (it stays on). dismissed true hides the checklist for the whole organization, false brings it back; dismissing needs google:manage (owner, admin). accountKind own_business (the owner layout) or agency (the multi-client layout) records the sign-up answer of who runs this account. It changes the menu, Home and Reviews for everyone in the organization, so changing it needs the owner role (not admin), and own_business is refused once the organization has more than one client. Pass only the fields to change. Writes nothing to Google.",
  input: z.object({ healthReportSeen: z.literal(true).optional(), dismissed: z.boolean().optional(), accountKind: z.enum(ACCOUNT_KINDS).optional() }),
  output: z.object({ healthReportSeen: z.boolean(), dismissed: z.boolean(), accountKind: z.enum(ACCOUNT_KINDS).nullable() }),
  permission: "location:manage",
  kind: "write",
  approval: "own_flow",
  async handler({ tx, actor, audit }, input) {
    if (input.dismissed !== undefined || input.accountKind !== undefined) authorize(actor, "google:manage");
    const [before] = await tx
      .select({ seen: organizations.healthReportSeenAt, dismissed: organizations.setupDismissedAt, kind: organizations.accountKind })
      .from(organizations)
      .where(eq(organizations.id, actor.orgId));
    const now = new Date();
    const patch: Partial<typeof organizations.$inferInsert> = {};
    if (input.healthReportSeen && !before?.seen) patch.healthReportSeenAt = now;
    if (input.dismissed !== undefined && (input.dismissed !== (before?.dismissed != null)))
      patch.setupDismissedAt = input.dismissed ? now : null;
    if (input.accountKind !== undefined && input.accountKind !== (before?.kind ?? null)) {
      // OM4: the answer is saved on the organization and changes the menu for everyone in it. The sign-up wizard is the owner's.
      if (actor.role !== "owner") throw new AccessError("FORBIDDEN", "Only the organization owner can change the account kind", { reason: "role_not_allowed", resource: "onboarding" });
      if (input.accountKind === "own_business") {
        const [{ n } = { n: 0 }] = await tx.select({ n: sql<number>`count(*)::int` }).from(workspaces).where(eq(workspaces.orgId, actor.orgId));
        if (n > 1) throw new CoreError("CONFLICT", `The simple (own business) layout is for one client; this organization has ${n}`);
      }
      patch.accountKind = input.accountKind;
    }
    if (Object.keys(patch).length > 0)
      await tx.update(organizations).set(patch).where(eq(organizations.id, actor.orgId));
    const after = {
      healthReportSeen: patch.healthReportSeenAt !== undefined || before?.seen != null,
      dismissed: "setupDismissedAt" in patch ? patch.setupDismissedAt !== null : before?.dismissed != null,
      accountKind: patch.accountKind ?? before?.kind ?? null,
    };
    await audit({
      action: "onboarding.update",
      entityType: "organization",
      entityId: actor.orgId,
      before: { healthReportSeen: before?.seen != null, dismissed: before?.dismissed != null, accountKind: before?.kind ?? null },
      after,
    });
    return after;
  },
});

/** How many times in the last 24 hours this organization's free first draft was given back after an AI failure. */
async function releasesToday(tx: Tx, orgId: string): Promise<number> {
  const [r] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.orgId, orgId),
        eq(auditLog.action, "onboarding.firstDraft"),
        gte(auditLog.createdAt, new Date(Date.now() - 86_400_000)),
        sql`${auditLog.after}->>'released' = 'true'`,
      ),
    );
  return r?.n ?? 0;
}

export const onboardingFirstDraft = defineAction({
  name: "onboarding.firstDraft",
  description:
    "The free first reply draft, once per organization. Drafts a reply with AI to the newest review that needs one and saves it as a DRAFT: it is never submitted, approved or published, and nothing goes to Google. The platform pays; nothing is taken from the account's credit. Sends that review's text to the AI provider (and, for a positive review, the business type, city and main services), so call it only when the person asks. Refused with CONFLICT when the free draft was already used, NOT_FOUND when no review needs a reply, AI_BUDGET_EXCEEDED over the monthly AI limit, NOT_CONFIGURED without an AI key. outcome 'blocked' (with blockedRuleIds) means a guardrail stopped the draft and nothing was saved (the free draft is then used). If instead the AI itself failed to give a clean text (blockedRuleIds AI.notes, AI.out_of_room, AI.declined, AI.stopped), it is asked once more and, when that fails too, the free draft is NOT used up: call again (at most 3 such gives-back per organization per day; after that the draft stays used). The result's blockedRuleIds says which. Needs review:draft, and the person must have acknowledged the one-time AI notice (aiNotice.acknowledge) first, else CONFLICT.",
  input: z.object({}),
  output: z.object({
    reviewId: z.string(),
    replyId: z.string().nullable(),
    outcome: z.enum(["drafted", "blocked"]),
    /** Why a blocked draft was blocked: guardrail rule ids, or AI.* ids when the AI itself failed. Empty when drafted. */
    blockedRuleIds: z.array(z.string()),
  }),
  permission: "review:draft",
  kind: "write",
  approval: "own_flow",
  async handler(ctx) {
    const { tx, actor, audit } = ctx;
    const reviewId = await newestReviewNeedingReply(tx, actor);
    if (!reviewId) throw new CoreError("NOT_FOUND", "No review is waiting for a reply.");
    if (!getAiModel(await aiEnvFresh())) throw new CoreError("NOT_CONFIGURED", "AI is not set up on this server");
    // The one-time AI notice is checked here too, so an MCP caller cannot send review text to the AI before a person has seen it.
    const [u] = await tx.select({ seen: users.aiNoticeSeenAt }).from(users).where(eq(users.id, actor.userId));
    if (!u?.seen) throw new CoreError("CONFLICT", "Acknowledge the AI notice first (aiNotice.acknowledge), then try again.");
    // Claim first: a second click waits on this row lock, then finds the column set. An error below rolls the claim back.
    const claimed = await tx
      .update(organizations)
      .set({ firstDraftReviewId: reviewId })
      .where(and(eq(organizations.id, actor.orgId), isNull(organizations.firstDraftReviewId)))
      .returning({ id: organizations.id });
    if (claimed.length === 0) throw new CoreError("CONFLICT", "The free first draft was already used.");
    const review = await loadReview(tx, actor, reviewId);
    let d = await draftForReview({ tx, actor, audit }, review, undefined, { waiveCharge: true });
    // The AI itself failed to give a clean text (notes, cut off, declined): we paid for that call, so it is not the person's
    // one free draft. Ask once more, and if it fails again give the claim back so they can click again. Both are bounded per
    // organization per day (FIRST_DRAFT), and a second call that cannot run keeps the first call's usage row.
    const aiFailed = () => d.status === "blocked" && d.blockedRuleIds.some((id) => id.startsWith("AI."));
    const mayRelease = aiFailed() && (await releasesToday(tx, actor.orgId)) < FIRST_DRAFT.maxReleasesPerDay;
    if (mayRelease) {
      try {
        d = await draftForReview({ tx, actor, audit }, review, undefined, { waiveCharge: true });
      } catch (e) {
        d = { ...d, blockedRuleIds: [retryFailure(e).id] }; // rethrows what is not a budget, credit or provider failure
      }
    }
    const released = mayRelease && aiFailed();
    if (released) await tx.update(organizations).set({ firstDraftReviewId: null }).where(eq(organizations.id, actor.orgId));
    let replyId: string | null = null;
    // Saved, NOT submitted: no auto-approve or auto-publish rule can send text nobody has read.
    if (d.status !== "blocked") replyId = (await reviewRepliesCreateDraft.handler(ctx, { reviewId, body: d.draft! })).reply.id;
    const outcome = replyId ? ("drafted" as const) : ("blocked" as const);
    await audit({ action: "onboarding.firstDraft", entityType: "review", entityId: reviewId, after: { replyId, outcome, released } }); // ids only, never text
    return { reviewId, replyId, outcome, blockedRuleIds: d.blockedRuleIds };
  },
});
