import Link from "next/link";
import type { aiVoiceGet, workspaceSettingsGet, workspacesList } from "@opengmb/core";
import { replyDraftOffer, roleHasPermission } from "@opengmb/core";
import { getLocale, getTranslations } from "next-intl/server";
import { AiUsagePanel } from "../../../../components/ai/ai-usage-panel";
import { AiVoiceForm } from "../../../../components/ai/ai-voice-form";
import { ChooseClient } from "../../../../components/choose-client";
import { SettingsShell } from "../../../../components/settings/settings-shell";
import { ErrorText, linkClass } from "../../../../components/ui";
import { WorkspaceSenderForm } from "../../../../components/workspace-sender-form";
import { WorkspaceTimeForm } from "../../../../components/workspace-time-form";
import { WorkspaceSettingsForm } from "../../../../components/workspace-settings-form";
import { actorContextFor } from "../../../../lib/auth";
import { requireUser } from "../../../../lib/guard";
import { currentScope } from "../../../../lib/scope-server";
import { aiVoice_get, workspaceSettings_get, workspaces_list } from "../../../_generated/actions";

type Handler<T extends { handler: (...a: never[]) => unknown }> = Awaited<ReturnType<T["handler"]>>;
type Settings = Handler<typeof workspaceSettingsGet>;
type Voice = Handler<typeof aiVoiceGet>;

export default async function ReplySettingsPage({ searchParams }: { searchParams: Promise<{ ws?: string }> }) {
  const t = await getTranslations("settings");
  const tCost = await getTranslations("aiCost");
  const { userId } = await requireUser();
  const { role, accountKind } = await actorContextFor(userId);
  const scope = await currentScope((await searchParams).ws);
  // OM4: an own-business account sees reply style, auto-draft, auto-reply and the AI cap only.
  const owner = accountKind === "own_business";
  const wsResult = await workspaces_list();
  const workspaces = wsResult.ok ? (wsResult.data as Handler<typeof workspacesList>).workspaces : [];
  const selected = workspaces.find((w) => w.id === scope.onlyWorkspaceId);
  const [settings, voice, others] = await Promise.all([
    selected ? workspaceSettings_get({ workspaceId: selected.id }) : null,
    selected ? aiVoice_get({ workspaceId: selected.id }) : null,
    Promise.all(
      workspaces
        .filter((w) => w.id !== selected?.id)
        .map((w) => workspaceSettings_get({ workspaceId: w.id })),
    ),
  ]);
  const otherRules = others.flatMap((r) => (r.ok ? [(r.data as Settings).autoApproveMinStars] : []));

  // Money text is staff-only (aiCost never reaches a client viewer's browser): it goes to the form as a string.
  const offer = replyDraftOffer();
  const price = new Intl.NumberFormat(await getLocale(), { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(offer.estimateMicroUsd / 1_000_000);
  const costNote = roleHasPermission(role, "review:configure") ? (!offer.aiOn ? tCost("off") : offer.charged ? tCost("draftPrice", { price }) : tCost("draftFree")) : null;

  return (
    <SettingsShell
      current="/settings/workspace"
      role={role}
      title={t(owner ? "workspace.ownerTitle" : "workspace.title")}
      description={t(owner ? "workspace.ownerDescription" : "workspace.description")}
    >
      {!wsResult.ok && <ErrorText message={`${wsResult.error.code}: ${wsResult.error.message}`} />}
      {wsResult.ok && workspaces.length === 0 && (
        <p className="text-sm text-muted-foreground">
          {t.rich("workspace.noClients", {
            link: (chunks) => (
              <Link href="/workspaces" className={linkClass}>
                {chunks}
              </Link>
            ),
          })}
        </p>
      )}
      {selected && (
        <p className="text-sm">{t("workspace.settingsFor", { name: selected.name })}</p>
      )}
      {!selected && workspaces.length > 0 && !owner && (
        <ChooseClient
          title={t("workspace.chooseTitle")}
          text={t("workspace.chooseText")}
          path="/settings/workspace"
          workspaces={workspaces}
        />
      )}
      {!selected && workspaces.length > 0 && owner && (
        <ChooseClient
          title={t("workspace.ownerChooseTitle")}
          text={t("workspace.ownerChooseText")}
          path="/settings/workspace"
          workspaces={workspaces}
        />
      )}
      {selected && !owner && (
        <WorkspaceTimeForm
          key={`${selected.timeZone}|${selected.dateFormat}`}
          workspaceId={selected.id}
          workspaceName={selected.name}
          timeZone={selected.timeZone}
          dateFormat={selected.dateFormat}
          derived={selected.timeZoneSource === "derived"}
          canConfigure={roleHasPermission(role, "review:configure")}
        />
      )}
      {selected && !owner && (
        <WorkspaceSenderForm
          key={JSON.stringify([selected.senderLegalName, selected.senderPostalAddress, selected.senderCompanyNumber, selected.senderPhone, selected.senderWebsite, selected.hipaaCoveredEntity])}
          workspaceId={selected.id}
          workspaceName={selected.name}
          initial={selected}
          canConfigure={roleHasPermission(role, "review:configure")}
        />
      )}
      {settings &&
        (settings.ok ? (
          <WorkspaceSettingsForm
            key={JSON.stringify(settings.data)}
            initial={settings.data as Settings}
            otherRules={otherRules}
            costNote={costNote}
            canConfigure={roleHasPermission(role, "review:configure")}
            ownerMode={owner}
          />
        ) : (
          <ErrorText message={`${settings.error.code}: ${settings.error.message}`} />
        ))}
      {selected && voice?.ok && (
        <AiVoiceForm
          key={JSON.stringify(voice.data)}
          workspaceId={selected.id}
          workspaceName={selected.name}
          initial={voice.data as Voice}
          canEdit={roleHasPermission(role, "review:draft")}
        />
      )}
      {roleHasPermission(role, "review:configure") && (
        <AiUsagePanel workspaceId={selected?.id} workspaceName={selected?.name} />
      )}
    </SettingsShell>
  );
}
