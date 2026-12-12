import Link from "next/link";
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { redirectClientHome } from "../../lib/client-home";
import { getTranslations } from "next-intl/server";
import { billingMode, emailConfigured, locationsNotFoundAmong, isMockGoogleMode, placesServerKey, reviewLinkSearchMode, roleHasPermission, type Role, integrationEnv } from "@opengmb/core";
import { actorContextFor, currentViewAs, getAuth, getDb } from "../../lib/auth";
import { requireUser } from "../../lib/guard";
import { resumePath } from "../../lib/sign-up-entry";
import { HIDDEN_SETUP_STEPS } from "../../lib/nav-private";
import { ageText, autoApproveText, withWs, reviewsNeedingYou, hiddenSteps, homeMode, moreLocationsCount, parseHomeSearch, setupSteps, syncedText, type Counts, type Queue, type TypeFilter } from "../../lib/home";
import type { AccountKind } from "@opengmb/core/owner-mode";
import { resumeWelcome } from "../../lib/owner-import";
import { liveStatus } from "../../lib/live-status";
import { attentionScope, type Scope } from "../../lib/scope";
import { currentScope, scopeData } from "../../lib/scope-server";
import { getTimeFormat } from "../../lib/time-format-server";
import { GoTo } from "../../components/focus-target";
import { ClientMessages } from "../../components/client-messages";
import { AutoApproveChipView } from "../../components/auto-approve-chip-view";
import { AgencyHome, Tiles } from "../../components/home/agency-home";
import { OwnerHome } from "../../components/home/owner-home";
import { ThisWeek } from "../../components/home/this-week/feed";
import { TwoFactorNudge } from "../../components/home/two-factor-nudge";
import { TrialWelcome } from "../../components/billing/trial";
import { FirstDraft } from "../../components/home/first-draft";
import type { FirstDraftState } from "../../lib/first-draft-click";
import { geogridHref } from "../../lib/rank-tracking";
import { reviewHref } from "../../lib/search-targets";
import { reviewDeepLink } from "@opengmb/core/owner-feed";
import { AllClear, ConnectGoogle, GoogleAccessLostNote, HomeSkeleton, LocationNotFoundNote, NewAccount, NoLocations, QueueError, RelinkNotes, WaitingToPublish } from "../../components/home/states";
import { PageHeader, secondaryButtonClass } from "../../components/ui";
import { attention_counts, attention_queue, googleConnections_list, onboarding_get } from "../_generated/actions";

const QUEUE_LIMIT = 50;

type HomeProps = { searchParams: Promise<{ ws?: string; type?: string; review?: string }> };

// The feed cards use the reply box and its guardrail notes from the Reviews copy, nothing else of it (lib/client-messages.test.ts checks this list).
const HOME_REVIEW_KEYS = { reviews: ["reply", "violations"] } as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The home namespaces are sent for this page only, not for the whole (app) shell.
export default function HomePage(props: HomeProps) {
  return (
    <ClientMessages set="home" only={HOME_REVIEW_KEYS}>
      <Home {...props} />
    </ClientMessages>
  );
}

async function Home({ searchParams }: HomeProps) {
  // Layouts do not re-run on every client navigation, so each page checks too.
  const { userId } = await requireUser();
  // Arrived through a link that still needs finishing (an invitation): do that before anything else.
  const resume = await resumePath();
  if (resume) redirect(resume);
  const { role, home, accountKind: kind } = await actorContextFor(userId);
  redirectClientHome(home);
  // OM3: a brand-new account (no client yet, never said who it is for) answers the sign-up questions first, and an owner
  // who said "my own business" but has no location at all yet resumes there. A platform admin viewing an account is never sent.
  if (role === "owner" && !(await currentViewAs())) {
    const data = await scopeData();
    if (!data.error && (data.workspaces.length === 0 || data.locations.length === 0)) {
      if (resumeWelcome({ accountKind: kind, clients: data.workspaces.length, locations: data.locations.length })) redirect("/welcome");
    }
  }
  const sp = await searchParams;
  const { type } = parseHomeSearch(sp);
  const scope = await currentScope(sp.ws);
  const t = await getTranslations("home");
  // Two-factor is optional: offer it, with a dismissible card, to people who have not turned it on.
  const session = await getAuth().api.getSession({ headers: await headers() });
  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-5">
      <PageHeader title={t("title")} />
      {session && !session.user.twoFactorEnabled ? <TwoFactorNudge /> : null}
      <Suspense fallback={null}>
        <TrialWelcome role={role} />
      </Suspense>
      <Suspense fallback={<HomeSkeleton />}>
        <HomeBody scope={scope} type={type} role={role} kind={kind} review={sp.review && UUID.test(sp.review) ? sp.review : undefined} />
      </Suspense>
    </div>
  );
}

// `review`: a link from the morning email or a push opens that review's reply card. When Home has no card for it (answered since, past the five
// shown, a narrower scope, a different layout) the link goes on to the Reviews page with the review selected.
async function HomeBody({ scope, type, role, kind, review }: { scope: Scope; type: TypeFilter; role: Role; kind: AccountKind | null; review?: string }) {
  const t = await getTranslations("home");
  const tf = await getTimeFormat(scope.urlWs ?? undefined);
  const wsId = scope.workspaceId; // the queue and counts filter by workspace only
  const ws = scope.urlWs ?? null; // a ?ws= deep link survives the pills and tiles
  // FX10: the group or location in the switcher narrows reviews to answer, open changes and failed replies, as on the pages the cards link to.
  const narrowed = attentionScope(scope);
  const input = { ...narrowed, limit: QUEUE_LIMIT };
  // Two independent reads: one failing never blanks the page.
  const canManageGoogle = roleHasPermission(role, "google:manage");
  const [queueRes, countsRes, onboardingRes, connectionsRes] = await Promise.all([
    attention_queue(input),
    attention_counts(narrowed),
    onboarding_get({}),
    canManageGoogle ? googleConnections_list() : null,
  ]);
  // OPS3: Google removed our access to a connection. Only people who can reconnect see it.
  const accessLost = !!connectionsRes?.ok && (connectionsRes.data as { connections: { accessLost: boolean }[] }).connections.some((c) => c.accessLost);
  // Google answers "not found" for a location: only people who can fix the Google connection see it, and only for locations in their scope.
  const notFound = canManageGoogle ? await locationsNotFoundAmong(getDb(), scope.locationIds) : [];
  const now = new Date().getTime(); // not Date.now(): react-hooks/purity rejects it in a component
  const writesOff = liveStatus(integrationEnv(), emailConfigured()).rows.find((r) => r.key === "writes")?.state !== "live";
  if (!queueRes.ok) {
    return (
      <div className="flex flex-col gap-4">
        {countsRes.ok ? <Tiles counts={countsRes.data as Counts} ws={ws} writesOff={writesOff} /> : null}
        <QueueError code={queueRes.error.code} message={queueRes.error.message} />
      </div>
    );
  }
  const raw = queueRes.data as Queue;
  // The cards show only locations in scope; the setup checklist stays org-wide.
  const q: Queue = { ...raw, locations: raw.locations.filter((l) => scope.locationIds.includes(l.id)) };
  const mode = homeMode(q, scope.activeLocations, kind);
  const hidden = hiddenSteps(HIDDEN_SETUP_STEPS, kind);
  const steps = setupSteps(q.setup, t, hidden);
  if (mode === "no_workspace") return <NewAccount steps={steps} />;
  if (mode === "no_google") {
    // The preview scan is paid from the trial credit, needs Places search, and works in one client.
    const scanWs = scope.workspaceId ?? scope.onlyWorkspaceId;
    const firstScan =
      billingMode() === "hosted" && roleHasPermission(role, "geogrid:manage") && reviewLinkSearchMode(process.env, !!(await placesServerKey().catch(() => null))?.trim()) !== "off" && scanWs
        ? { workspaceId: scanWs }
        : null;
    return <ConnectGoogle steps={steps} canConnect={roleHasPermission(role, "google:manage")} sampleAvailable={isMockGoogleMode()} firstScan={firstScan} />;
  }
  if (mode === "no_locations") return <NoLocations anyInactive={q.setup.locations > 0} steps={steps} />;

  const synced = syncedText(q.lastReviewSyncAt, ageText(q.lastReviewSyncAt, now, t), t);
  const chip = autoApproveText(q.autoApprove.map((a) => a.minStars as 4 | 5), t);
  const clients = wsId ? 1 : q.setup.workspaces;
  // OM5: owner Home leads with the This week feed, which replaces the "reviews need you" card.
  const feed = mode === "owner" && roleHasPermission(role, "review:read");
  if (review && !feed) return <GoTo href={withWs(reviewDeepLink(review, false), ws)} />;
  // FX10: everything narrows to a group or location except the caller's own agent proposals.
  const clientWide = (scope.kind === "group" || scope.kind === "location") && q.counts.proposals > 0;
  const meta =
    mode === "agency"
      ? t("meta.agency", { day: tf.day(tf.today(wsId), wsId), clients, active: scope.activeLocations, synced })
      : q.counts.total === 0
        ? t("meta.nothing")
        : t("meta.count", { n: q.counts.total });
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">{meta}</p>
        <div className="flex flex-wrap items-center gap-2">
          {chip && mode === "owner" ? <AutoApproveChipView text={chip} href="/settings/workspace" /> : null}
          {roleHasPermission(role, "review:draft") ? (
            <Link href="/posts?view=compose" className={secondaryButtonClass}>{t("newPost")}</Link>
          ) : null}
        </div>
      </div>
      {clientWide ? <p className="text-xs text-muted-foreground">{t("meta.clientWide")}</p> : null}
      {onboardingRes.ok ? (
        <FirstDraft
          state={(onboardingRes.data as { firstDraft: FirstDraftState }).firstDraft}
          canDraft={roleHasPermission(role, "review:draft")}
          hasLocations={scope.activeLocations > 0}
          reviewHref={reviewHref((onboardingRes.data as { firstDraft: FirstDraftState }).firstDraft.reviewId ?? "")}
          rankHref={geogridHref({ view: "new" })}
        />
      ) : null}
      {accessLost ? <GoogleAccessLostNote /> : null}
      {notFound.length > 0 ? <LocationNotFoundNote name={notFound[0]!.name} more={notFound.length - 1} /> : null}
      <RelinkNotes relink={q.relink} />
      <WaitingToPublish n={q.counts.waitingToPublish} writesOff={writesOff} ws={ws} />
      {q.counts.total === 0 && mode === "agency" ? (
        <AllClear active={scope.activeLocations} synced={synced} />
      ) : mode === "agency" ? (
        <AgencyHome q={q} ws={ws} type={type} now={now} writesOff={writesOff} hidden={hidden} />
      ) : (
        <>
          {q.counts.total === 0 ? <AllClear active={scope.activeLocations} synced={synced} /> : null}
          {feed ? (
            <Suspense fallback={null}>
              <ThisWeek focusId={review} scope={scope} waiting={reviewsNeedingYou(q.counts)} now={now} locations={scope.activeLocations} negativeMax={q.counts.negativeMaxStars} allClear={q.counts.total === 0} />
            </Suspense>
          ) : null}
          <OwnerHome q={q} feed={feed} ws={ws} now={now} canDismiss={roleHasPermission(role, "google:manage")} hidden={hidden} moreLocations={moreLocationsCount(scope.activeLocations, q.locations.length)} finishHref={kind === "own_business" && (q.setup.googleConnections === 0 || q.setup.locations === 0) ? "/welcome" : undefined} />
        </>
      )}
    </div>
  );
}
