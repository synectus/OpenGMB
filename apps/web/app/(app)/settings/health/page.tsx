import { getTranslations } from "next-intl/server";
import type { monitoringOverview } from "@opengmb/core";
import { isPlatformAdmin, roleHasPermission } from "@opengmb/core";
import { TableWrap, tdClass, thClass } from "../../../../components/page-parts";
import { HealthLimits } from "../../../../components/settings/health-limits";
import { SentryTestButton } from "../../../../components/settings/sentry-test-button";
import { SettingsShell } from "../../../../components/settings/settings-shell";
import { EmptyState, ErrorText, Panel } from "../../../../components/ui";
import { actorContextFor, getDb } from "../../../../lib/auth";
import { requireUser } from "../../../../lib/guard";
import { monitoring_overview } from "../../../_generated/actions";

type Out = Awaited<ReturnType<typeof monitoringOverview.handler>>;

export default async function SystemHealthPage() {
  const t = await getTranslations("settingsStatus");
  const SOURCE: Record<Out["errors"][number]["source"], string> = {
    web: t("health.sourceWeb"),
    worker: t("health.sourceWorker"),
    mcp: t("health.sourceMcp"),
  };
  const { userId } = await requireUser();
  const { role } = await actorContextFor(userId);
  const shell = {
    current: "/settings/health",
    role,
    title: t("health.title"),
    description: t("health.description"),
  };
  if (!roleHasPermission(role, "member:invite") || !(await isPlatformAdmin(getDb(), userId))) {
    return (
      <SettingsShell {...shell}>
        <p className="text-sm">{t("health.noAccess")}</p>
      </SettingsShell>
    );
  }
  const res = await monitoring_overview({});
  if (!res.ok) {
    return (
      <SettingsShell {...shell}>
        <ErrorText message={`${res.error.code}: ${res.error.message}`} />
      </SettingsShell>
    );
  }
  const d = res.data as Out;
  // FX8: every time on this page is UTC and says so (it used to follow the viewer's own zone with no label, so "05:05" was 11:05 UTC).
  const when = (iso: string | null) => (iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : t("never"));
  const pf = d.providerFailures;
  const perProvider = new Map<string, { ourKey: number[]; customer: number[]; kinds: Set<string> }>();
  pf.days.forEach((day, i) => {
    for (const r of day.rows) {
      const e = perProvider.get(r.provider) ?? { ourKey: [0, 0], customer: [0, 0], kinds: new Set<string>() };
      const slot = r.payer === "platform" ? e.ourKey : e.customer;
      slot[i] = (slot[i] ?? 0) + r.count;
      e.kinds.add(r.kind.replace(/_/g, " "));
      perProvider.set(r.provider, e);
    }
  });
  const providerRows = [...perProvider].sort((a, b) => a[0].localeCompare(b[0]));
  const ai = d.aiHealth;
  const aiText = !ai
    ? t("health.aiNone")
    : ai.status === "ok"
      ? t("health.aiOk", { when: when(ai.startedAt) })
      : ai.status === "failed"
        ? t("health.aiFailed", { when: when(ai.startedAt), error: ai.error ?? "-" })
        : t("health.aiRunning", { when: when(ai.startedAt) });
  const workerText =
    d.worker.state === "ok"
      ? t("health.workerRunning")
      : d.worker.state === "down"
        ? t("health.workerStopped", { minutes: String(d.worker.staleAfterMinutes) })
        : t("health.workerNone");

  return (
    <SettingsShell {...shell}>
      <Panel
        title={t("health.alertsTitle")}
        description={
          d.alertDelivery === "email"
            ? t("health.alertsEmail")
            : t("health.alertsLog")
        }
      >
        <p className="text-sm">
          {t("health.backgroundWorker")}{" "}
          <span className={d.worker.state === "down" ? "font-semibold text-bad" : "font-semibold"}>{workerText}</span>
          {d.worker.lastHeartbeatAt && (
            <span className="text-muted-foreground"> {t("health.lastSeen", { when: when(d.worker.lastHeartbeatAt) })}</span>
          )}
        </p>
      </Panel>

      <p className="text-sm text-muted-foreground">{t("health.timesUtc")}</p>

      <Panel title={t("health.aiTitle")}>
        <p className="text-sm">
          <span className={ai && ai.status !== "ok" ? "font-semibold text-bad" : "font-semibold"}>{aiText}</span>
          {ai?.stale ? <span className="text-muted-foreground"> {t("health.aiStale")}</span> : null}
        </p>
      </Panel>

      <section aria-label={t("health.providerTitle")} className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <h2 className="font-display text-lg font-bold">{t("health.providerTitle")}</h2>
          <p className="text-sm text-muted-foreground">{t("health.providerBody")}</p>
          <p className="text-sm">
            {pf.lastAlerts.length === 0
              ? t("health.noAlerts")
              : t("health.lastAlert", { provider: pf.lastAlerts[0]!.provider, kind: pf.lastAlerts[0]!.kind.replace(/_/g, " "), when: when(pf.lastAlerts[0]!.at) })}
          </p>
        </div>
        {providerRows.length === 0 ? (
          <EmptyState title={t("health.noProviderFailures")}>{pf.days.map((x) => x.day).join(", ")}</EmptyState>
        ) : (
          <TableWrap>
            <table className="w-full min-w-[520px] text-left text-sm">
              <thead className="border-b border-border bg-muted">
                <tr>
                  <th scope="col" className={thClass}>{t("health.colProvider")}</th>
                  <th scope="col" className={thClass}>{t("health.colOurKey")}</th>
                  <th scope="col" className={thClass}>{t("health.colCustomer")}</th>
                  <th scope="col" className={thClass}>{t("health.colKinds")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {providerRows.map(([name, e]) => (
                  <tr key={name}>
                    <td className={`${tdClass} font-semibold`}>{name}</td>
                    <td className={`${tdClass} tabular-nums`}>{e.ourKey[0]} / {e.ourKey[1]}</td>
                    <td className={`${tdClass} tabular-nums`}>{e.customer[0]} / {e.customer[1]}</td>
                    <td className={tdClass}>{[...e.kinds].sort().join(", ")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
        )}
      </section>

      <HealthLimits when={when} />
      {process.env.NEXT_PUBLIC_SENTRY_DSN ? <SentryTestButton label={t("health.sentryTest")} /> : null}

      <section aria-label={t("health.recentErrors")} className="flex flex-col gap-3">
        <h2 className="font-display text-lg font-bold">{t("health.recentErrors")}</h2>
        {d.errors.length === 0 ? (
          <EmptyState title={t("health.noErrors")}>{t("health.noErrorsBody")}</EmptyState>
        ) : (
          <TableWrap>
            <table className="w-full min-w-[640px] text-left text-sm">
              <thead className="border-b border-border bg-muted">
                <tr>
                  <th scope="col" className={thClass}>{t("health.colWhat")}</th>
                  <th scope="col" className={thClass}>{t("health.colWhere")}</th>
                  <th scope="col" className={thClass}>{t("health.colTimes")}</th>
                  <th scope="col" className={thClass}>{t("health.colFirst")}</th>
                  <th scope="col" className={thClass}>{t("health.colLast")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {d.errors.map((e) => (
                  <tr key={e.fingerprint}>
                    <td className={`${tdClass} max-w-[360px] whitespace-pre-wrap break-words`}>
                      {e.message}
                      {e.context && (
                        <p className="mt-1 text-xs text-muted-foreground">
                          {t("health.about")} <code className="font-mono whitespace-pre-wrap break-words">{e.context}</code>
                        </p>
                      )}
                    </td>
                    <td className={tdClass}>{SOURCE[e.source]}</td>
                    <td className={`${tdClass} tabular-nums`}>{e.count}</td>
                    <td className={`${tdClass} tabular-nums`}>{when(e.firstSeenAt)}</td>
                    <td className={`${tdClass} tabular-nums`}>{when(e.lastSeenAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
        )}
      </section>

      <section aria-label={t("health.googleUsage")} className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <h2 className="font-display text-lg font-bold">{t("health.googleUsage")}</h2>
          <p className="text-sm text-muted-foreground">
            {t("health.googleUsageBody", {
              limit: String(d.google.limitPerMinute),
              busiest: String(d.google.busiestMinuteLastHour),
            })}
          </p>
        </div>
        {d.google.days.length === 0 ? (
          <EmptyState title={t("health.noCalls")}>{t("health.noCallsBody")}</EmptyState>
        ) : (
          <TableWrap>
            <table className="w-full min-w-[480px] text-left text-sm">
              <thead className="border-b border-border bg-muted">
                <tr>
                  <th scope="col" className={thClass}>{t("health.colDay")}</th>
                  <th scope="col" className={thClass}>{t("health.colTotal")}</th>
                  <th scope="col" className={thClass}>{t("health.colByKind")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {d.google.days.map((day) => (
                  <tr key={day.day}>
                    <td className={`${tdClass} tabular-nums`}>{day.day}</td>
                    <td className={`${tdClass} font-semibold tabular-nums`}>{day.total}</td>
                    <td className={tdClass}>
                      {day.methods.map((m) => `${m.method} ${m.calls}`).join(", ")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
        )}
      </section>
    </SettingsShell>
  );
}
