import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { POST_LANGUAGES, marketForTimeZone } from "@opengmb/core";
import { redirectClientHome } from "../../../lib/client-home";
import { actorContextFor } from "../../../lib/auth";
import { googleCallbackError } from "../../../lib/google-connection";
import { requireUser } from "../../../lib/guard";
import { scopeData } from "../../../lib/scope-server";
import { resumePath } from "../../../lib/sign-up-entry";
import { ClientMessages } from "../../../components/client-messages";
import { ConnectStep } from "../../../components/welcome/connect-step";
import { FirstStep } from "../../../components/welcome/first-step";
import { ImportStep } from "../../../components/welcome/import-step";
import { KindStep } from "../../../components/welcome/kind-step";
import { ReplyStep } from "../../../components/welcome/reply-step";
import { StepFrame, type WelcomeStep } from "../../../components/welcome/step-frame";
import { StyleStep } from "../../../components/welcome/style-step";
import { PageHeader } from "../../../components/ui";
import { googleConnections_list, onboarding_get, workspaceSettings_get } from "../../_generated/actions";

type Props = { searchParams: Promise<{ step?: string; error?: string }> };

export default function WelcomePage(props: Props) {
  return (
    <ClientMessages set="welcome">
      <Welcome {...props} />
    </ClientMessages>
  );
}

const LATE_STEPS = ["style", "reply", "first"] as const;

async function Welcome({ searchParams }: Props) {
  const { userId } = await requireUser();
  const resume = await resumePath();
  if (resume) redirect(resume);
  const { role, home } = await actorContextFor(userId);
  redirectClientHome(home);
  // Only the person who made the account answers these questions; teammates and clients never see them.
  if (role !== "owner") redirect("/");
  const sp = await searchParams;
  const [t, ob, conns, data] = await Promise.all([getTranslations("welcome"), onboarding_get({}), googleConnections_list(), scopeData()]);
  const accountKind = ob.ok ? (ob.data as { accountKind: "own_business" | "agency" | null }).accountKind : null;
  if (accountKind === "agency") redirect("/");
  const connections = conns.ok ? (conns.data as { connections: { id: string; email: string; accessLost: boolean }[]; sampleAvailable: boolean }) : null;
  const usable = (connections?.connections ?? []).filter((c) => !c.accessLost);
  const activeLocation = data.locations.find((l) => l.status === "active");

  // The step is read from facts: what is saved decides how far this person got. Only the last three are asked for in the URL.
  const wanted = LATE_STEPS.find((s) => s === sp.step);
  const step: WelcomeStep =
    accountKind === null ? "kind" : usable.length === 0 ? "connect" : !activeLocation ? "import" : (wanted ?? "style");
  const workspace = data.workspaces.find((w) => w.id === activeLocation?.workspaceId);

  // Healthcare (by Google category) or a HIPAA covered entity: the auto-reply choices are not offered.
  let replyLocked = false;
  if (step === "reply" && workspace) {
    const ws = await workspaceSettings_get({ workspaceId: workspace.id });
    replyLocked = !ws.ok || (ws.data as { autoApproveLocked: boolean }).autoApproveLocked; // fail closed
  }

  const names = Object.fromEntries((["kind", "connect", "import", "style", "reply", "first"] as const).map((s) => [s, t(`steps.${s}`)])) as Record<WelcomeStep, string>;
  const frame = { progress: t("progress", { n: ["kind", "connect", "import", "style", "reply", "first"].indexOf(step) + 1, total: 6 }), names, step };

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-5">
      <PageHeader title={t("title")} />
      {step === "kind" ? (
        <StepFrame {...frame} title={t("kind.title")} intro={t("kind.intro")}>
          <KindStep />
        </StepFrame>
      ) : step === "connect" ? (
        <StepFrame {...frame} title={t("connect.title")} intro={t("connect.intro")}>
          <ConnectStep sampleAvailable={!!connections?.sampleAvailable} errorText={sp.error ? googleCallbackError(sp.error).text : null} />
        </StepFrame>
      ) : step === "import" ? (
        <StepFrame {...frame} title={t("import.title")}>
          <ImportStep connectionId={usable[0]!.id} />
        </StepFrame>
      ) : step === "style" && workspace ? (
        <StepFrame {...frame} title={t("style.title")} intro={t("style.intro")}>
          <StyleStep
            workspaceId={workspace.id}
            businessName={workspace.name}
            market={marketForTimeZone(workspace.timeZone)}
            languages={POST_LANGUAGES.map((l) => ({ code: l.code, label: l.label }))}
          />
        </StepFrame>
      ) : step === "reply" && workspace ? (
        <StepFrame {...frame} title={t("reply.title")} intro={t("reply.intro")}>
          <ReplyStep workspaceId={workspace.id} locked={replyLocked} />
        </StepFrame>
      ) : (
        <StepFrame {...frame} title={t("first.title")} intro={t("first.intro")}>
          <FirstStep />
        </StepFrame>
      )}
    </div>
  );
}
