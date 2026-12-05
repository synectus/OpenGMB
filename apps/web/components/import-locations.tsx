"use client";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { locations_import, locations_listAvailable } from "../app/_generated/actions";
import { firstImportPick, importResultLabel, importResultTone, isPickable, locationLabel, type Available } from "../lib/locations";
import { pollImport, type ImportResult as Result } from "./import-poll";
import { buttonClass, ErrorText, linkClass, secondaryButtonClass } from "./ui";

const TONE = {
  good: "bg-good-bg text-good",
  warn: "bg-warn-bg text-warn",
  bad: "bg-bad-bg text-bad",
  neutral: "bg-muted text-foreground",
} as const;

function InfoRow({ children }: { children: string }) {
  return (
    <p role="status" className="flex items-center gap-2 rounded-control bg-info-bg px-3 py-2 text-sm text-info">
      <svg aria-hidden viewBox="0 0 24 24" className="size-4 animate-spin" fill="none" stroke="currentColor" strokeWidth={2}>
        <path d="M12 3a9 9 0 1 0 9 9" />
      </svg>
      {children}
    </p>
  );
}

export function ImportLocations({
  workspaceId,
  connections,
  max,
  guided = false,
}: {
  workspaceId: string;
  connections: { id: string; email: string }[];
  max: number;
  /** After the first Google connection: load the locations on arrival and tick the first one. */
  guided?: boolean;
}) {
  const t = useTranslations("locations");
  const router = useRouter();
  const [connectionId, setConnectionId] = useState(connections[0]?.id ?? "");
  const [available, setAvailable] = useState<Available | null>(null);
  const [picked, setPicked] = useState<Record<string, string>>({}); // locationName -> accountName
  const [titles, setTitles] = useState<Record<string, string>>({}); // locationName -> title
  const [results, setResults] = useState<Result[] | null>(null);
  const [queued, setQueued] = useState<string[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [hideUnverified, setHideUnverified] = useState(false);

  const count = Object.keys(picked).length;
  const fail = (e: { code: string; message: string }) => setError(`${e.code}: ${e.message}`);
  const titleOf = (name: string) => titles[name] ?? name;

  async function load() {
    setBusy(true);
    setLoading(true);
    setError(null);
    setResults(null);
    const r = await locations_listAvailable({ connectionId });
    setBusy(false);
    setLoading(false);
    if (!r.ok) return fail(r.error);
    const accounts = (r.data as { accounts: Available }).accounts;
    setAvailable(accounts);
    setTitles(Object.fromEntries(accounts.flatMap((a) => a.locations.map((l) => [l.locationName, l.title]))));
    setPicked(guided ? firstImportPick(accounts) : {});
    setHideUnverified(false);
  }

  const autoLoaded = useRef(false);
  useEffect(() => {
    if (!guided || autoLoaded.current || !connectionId) return;
    autoLoaded.current = true;
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on arrival
  }, []);

  // Only a definite false counts as unverified; unknown (null) rows are never hidden.
  const unverified = (l: { hasVoiceOfMerchant: boolean | null }) => l.hasVoiceOfMerchant === false;
  const unverifiedCount = (available ?? []).reduce((n, a) => n + a.locations.filter(unverified).length, 0);
  // Held by someone else's working account and listed by this Google account: importing moves it here, so say what that does.
  const otherAccountCount = (available ?? []).reduce(
    (n, a) => n + a.locations.filter((l) => l.alreadyImported && !l.importedWorkspace && l.claim === "google").length,
    0,
  );
  function toggleHideUnverified(on: boolean) {
    setHideUnverified(on);
    if (!on || !available) return;
    const hidden = new Set(available.flatMap((a) => a.locations.filter(unverified).map((l) => l.locationName)));
    setPicked((p) => Object.fromEntries(Object.entries(p).filter(([name]) => !hidden.has(name))));
  }

  async function doImport() {
    setBusy(true);
    setError(null);
    const names = Object.keys(picked);
    setQueued(names);
    const r = await locations_import({
      connectionId,
      workspaceId,
      locations: Object.entries(picked).map(([locationName, accountName]) => ({ accountName, locationName })),
    });
    if (!r.ok) {
      setBusy(false);
      setQueued(null);
      return fail(r.error);
    }
    const { importId } = r.data as { importId: string };
    const p = await pollImport(importId);
    if (p.state === "done") {
      setResults(p.results);
      setAvailable(null);
    } else if (p.state === "error") fail(p.error);
    else if (p.state === "failed") setError(t("importFailed", { error: p.error }));
    else setError(t("stillImporting"));
    setBusy(false);
    setQueued(null);
    router.refresh();
  }

  if (connections.length === 0) {
    return (
      <div className="flex flex-col gap-2 text-sm text-muted-foreground">
        <p>{t("connectNote")}</p>
        <Link href="/settings/google" className={linkClass}>
          {t("connectGoogle")}
        </Link>
      </div>
    );
  }

  const note = { text: count > max ? t("pickUpTo", { max }) : t("selectedUpTo", { count, max }), over: count > max };
  const resultKnown = ["imported", "already_imported", "relinked", "exists_inactive", "reactivated", "taken_over", "conflict", "not_found"];
  const resultText = (r: Result) =>
    r.result === "exists_inactive" && r.workspaceName
      ? t("result_exists_inactive_in", { client: r.workspaceName })
      : r.result === "conflict" && r.reason === "other_client" && r.workspaceName
        ? t("result_conflict_other_client", { client: r.workspaceName })
        : r.result === "conflict" && r.reason === "lost_race"
          ? t("result_conflict_lost_race")
          : resultKnown.includes(r.result)
            ? t(`result_${r.result}` as "result_imported")
            : importResultLabel(r.result);
  const pickerNoteText = (l: { alreadyImported: boolean; needsRelink: boolean; importedWorkspace: { name: string } | null; claim?: "stale" | "yours" | "google" | null }) => {
    if (!l.alreadyImported) return "";
    if (l.needsRelink) return t("pickerImportedNeedsRelink", { client: l.importedWorkspace?.name ?? "" });
    if (l.claim) return t(l.claim === "stale" ? "pickerMoveStale" : l.claim === "yours" ? "pickerMoveYours" : "pickerMoveGoogle");
    return l.importedWorkspace ? t("pickerAlreadyImported", { client: l.importedWorkspace.name }) : t("pickerOtherOrg");
  };
  const fresh = (results ?? [])
    .filter((r) => ["imported", "relinked", "reactivated", "taken_over"].includes(r.result))
    .map((r) => titleOf(r.locationName));
  const queuedText =
    fresh.length === 0
      ? null
      : fresh.length === 1
        ? t("queuedOne", { title: fresh[0]! })
        : t("queuedMany", { titles: fresh.join(", ") });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-sm font-semibold text-foreground">
          {t("googleAccount")}
          <select
            value={connectionId}
            onChange={(e) => setConnectionId(e.target.value)}
            className="min-h-(--control-h) rounded-control border border-input bg-card px-3 text-sm font-normal focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
          >
            {connections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.email}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className={secondaryButtonClass} onClick={load} disabled={busy}>
          {t("loadLocations")}
        </button>
      </div>

      {loading && (
        <div className="flex flex-col gap-2">
          {["w-4/5", "w-2/3", "w-3/4"].map((w) => (
            <div key={w} aria-hidden className={`h-4 ${w} animate-pulse rounded bg-muted`} />
          ))}
          <InfoRow>{t("readingFromGoogle")}</InfoRow>
        </div>
      )}

      {guided && available && count > 0 && !results && (
        <p role="status" className="rounded-control bg-info-bg px-3 py-2 text-sm text-info">
          {t("guidedTicked")}
        </p>
      )}

      {available && unverifiedCount > 0 && (
        <label className="flex items-center gap-2 text-sm text-foreground">
          <input type="checkbox" className="accent-primary" checked={hideUnverified} onChange={(e) => toggleHideUnverified(e.target.checked)} />
          {t("hideUnverified", { count: unverifiedCount })}
        </label>
      )}

      {available && otherAccountCount > 0 && (
        <p role="status" className="rounded-control bg-info-bg px-3 py-2 text-sm text-info">
          {t("otherAccountHelp")}
        </p>
      )}

      {available?.map((a) => (
        <fieldset key={a.accountName} className="flex flex-col gap-1 rounded-control border border-border p-3 text-sm">
          <legend className="px-1 font-semibold text-foreground">{t("loadedLine", { account: a.displayName, count: a.locations.length })}</legend>
          {a.locations.filter((l) => !(hideUnverified && unverified(l))).map((l) => {
            const disabled = !isPickable(l);
            return (
              <label key={l.locationName} className={`flex items-start gap-2 py-1 ${disabled ? "text-muted-foreground" : "text-foreground"}`}>
                <input
                  type="checkbox"
                  className="mt-0.5 accent-primary"
                  disabled={disabled}
                  checked={l.locationName in picked}
                  onChange={(e) => {
                    const next = { ...picked };
                    if (e.target.checked) next[l.locationName] = a.accountName;
                    else delete next[l.locationName];
                    setPicked(next);
                  }}
                />
                <span>
                  {locationLabel(l)}
                  {pickerNoteText(l)}
                  {disabled && l.importedLocationId && (
                    <>
                      {" "}
                      <Link href={`/locations/${l.importedLocationId}#remove`} className={linkClass}>
                        {t("pickerRemoveLink")}
                      </Link>
                    </>
                  )}
                  {unverified(l) && (
                    <span title={t("notVerifiedTitle")} className="ml-2 rounded-control bg-warn-bg px-2 py-0.5 text-xs font-semibold text-warn">
                      {t("notVerified")}
                    </span>
                  )}
                </span>
              </label>
            );
          })}
          {a.truncated && <p className="text-warn">{t("moreExist")}</p>}
        </fieldset>
      ))}

      {available && (
        <div className="flex flex-col gap-2">
          {note.over && (
            <p role="status" className="rounded-control border border-warn-border bg-warn-bg px-3 py-2 text-sm text-warn">
              {note.text}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className={buttonClass} disabled={busy || count === 0 || note.over} onClick={doImport}>
              {t("importSelected", { count })}
            </button>
            <span className="text-sm text-muted-foreground">{note.over ? t("selectedCount", { count }) : note.text}</span>
          </div>
        </div>
      )}

      {queued && (
        <div className="flex flex-col gap-2">
          <ul className="flex flex-col gap-1 text-sm" aria-label={t("importProgress")}>
            {queued.map((n) => (
              <li key={n} className={`rounded-control px-3 py-1.5 ${TONE.neutral}`}>
                {t("queuedItem", { title: titleOf(n) })}
              </li>
            ))}
          </ul>
          <InfoRow>{t("waitingWorker")}</InfoRow>
        </div>
      )}

      <ErrorText message={error} />

      {results && (
        <div className="flex flex-col gap-2">
          <ul className="flex flex-col gap-1 text-sm" aria-label={t("importResults")}>
            {results.map((r) => (
              <li key={r.locationName} className={`rounded-control px-3 py-1.5 ${TONE[importResultTone(r.result)]}`}>
                <span className="font-semibold">{titleOf(r.locationName)}:</span> {resultText(r)}
              </li>
            ))}
          </ul>
          {queuedText && <p className="text-sm text-muted-foreground">{queuedText}</p>}
          {guided && fresh.length > 0 && (
            <div>
              <Link href="/" className={buttonClass}>
                {t("guidedContinue")}
              </Link>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
