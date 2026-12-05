"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { locations_import, locations_listAvailable, workspaces_create, workspaces_list, workspaces_rename } from "../../app/_generated/actions";
import type { Available } from "../../lib/locations";
import { clientNameFor, importOutcome, planOwnerImport, type OwnerLocation } from "../../lib/owner-import";
import { pollImport } from "../import-poll";
import { buttonClass, ErrorText, linkClass, secondaryButtonClass } from "../ui";

type Phase = "loading" | "pick" | "working" | "none" | "failed" | "moved";

/**
 * Step 3: the business. One location is set up with no screen: a client named after it is created, then the location is
 * imported with the same job and poller the import page uses. Several: the person picks one.
 */
export function ImportStep({ connectionId }: { connectionId: string }) {
  const t = useTranslations("welcome.import");
  const tl = useTranslations("locations");
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>("loading");
  const [options, setOptions] = useState<OwnerLocation[]>([]);
  const [picked, setPicked] = useState("");
  const [working, setWorking] = useState("");
  const [none, setNone] = useState<{ unverified: number; here: number; elsewhere: number }>({ unverified: 0, here: 0, elsewhere: 0 });
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);
  const madeClient = useRef<{ id: string; name: string } | null>(null);

  async function ensureClient(name: string): Promise<string | null> {
    // A client made for an earlier pick whose import failed is still empty: rename it for the new pick instead of leaving it behind.
    if (madeClient.current) {
      const r = await workspaces_rename({ workspaceId: madeClient.current.id, name });
      if (r.ok || r.error.code === "CONFLICT") {
        madeClient.current.name = name;
        if (r.ok) return madeClient.current.id;
      }
    }
    const made = await workspaces_create({ name });
    if (made.ok) {
      const id = (made.data as { workspace: { id: string } }).workspace.id;
      madeClient.current = { id, name };
      return id;
    }
    // A first attempt that stopped half way left the client behind: use it.
    if (made.error.code === "CONFLICT") {
      const all = await workspaces_list();
      const same = all.ok ? (all.data as { workspaces: { id: string; name: string }[] }).workspaces.find((w) => w.name.toLowerCase() === name.toLowerCase()) : null;
      if (same) return same.id;
    }
    setError(made.error.message);
    return null;
  }

  function next() {
    router.push("/welcome?step=style");
    router.refresh();
  }

  async function run(loc: OwnerLocation) {
    setPhase("working");
    setWorking(loc.title);
    setError(null);
    const workspaceId = await ensureClient(clientNameFor(loc.title));
    if (!workspaceId) return setPhase("failed");
    const r = await locations_import({ connectionId, workspaceId, locations: [{ accountName: loc.accountName, locationName: loc.locationName, ...(loc.moves ? {} : { onlyIfStale: true }) }] });
    if (!r.ok) {
      setError(r.error.message);
      return setPhase("failed");
    }
    const p = await pollImport((r.data as { importId: string }).importId);
    if (p.state === "error") setError(p.error.message);
    else if (p.state === "failed") setError(t("importFailed", { error: p.error }));
    else if (p.state === "timeout") setError(t("notDone"));
    else {
      const out = importOutcome(p.results);
      if (out.kind === "ok") return next();
      if (out.kind === "taken_over") return setPhase("moved");
      setError(tl(out.key as "result_imported", out.values));
    }
    setPhase("failed");
  }

  async function load() {
    setPhase("loading");
    setError(null);
    const r = await locations_listAvailable({ connectionId });
    if (!r.ok) {
      setError(r.error.message);
      return setPhase("failed");
    }
    const plan = planOwnerImport((r.data as { accounts: Available }).accounts);
    if (plan.kind === "auto") return void run(plan.location);
    if (plan.kind === "pick") {
      setOptions(plan.options);
      setPicked(plan.options[0]!.locationName);
      return setPhase("pick");
    }
    setNone({ unverified: plan.unverified, here: plan.here, elsewhere: plan.elsewhere });
    setPhase("none");
  }

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on arrival
  }, []);

  if (phase === "loading" || phase === "working") {
    return (
      <p role="status" className="flex items-center gap-2 rounded-control bg-info-bg px-3 py-2 text-sm text-info">
        <svg aria-hidden viewBox="0 0 24 24" className="size-4 animate-spin" fill="none" stroke="currentColor" strokeWidth={2}>
          <path d="M12 3a9 9 0 1 0 9 9" />
        </svg>
        {phase === "loading" ? t("loading") : t("settingUp", { title: working })}
      </p>
    );
  }

  if (phase === "moved") {
    return (
      <div className="flex flex-col items-start gap-3">
        <p role="status" className="rounded-control bg-info-bg px-3 py-2 text-sm text-info">{t("takenOver", { title: working })}</p>
        <button type="button" className={buttonClass} onClick={next}>{t("continue")}</button>
      </div>
    );
  }

  if (phase === "pick") {
    return (
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          const loc = options.find((o) => o.locationName === picked);
          if (loc) void run(loc);
        }}
      >
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-sm text-muted-foreground">{t("pickIntro")}</legend>
          {options.map((o) => (
            <label key={o.locationName} className="flex cursor-pointer items-start gap-3 rounded-control border border-input bg-card p-3 text-sm has-[:checked]:border-ring has-[:checked]:bg-info-bg">
              <input type="radio" name="business" value={o.locationName} checked={picked === o.locationName} onChange={() => setPicked(o.locationName)} className="mt-1" />
              <span className="flex flex-col">
                <strong className="text-foreground">{o.title}</strong>
                {o.addressSummary ? <span className="text-muted-foreground">{o.addressSummary}</span> : null}
                {o.moves ? <span className="text-muted-foreground">{t("pickMoves")}</span> : null}
              </span>
            </label>
          ))}
        </fieldset>
        <button type="submit" className={`${buttonClass} self-start`}>
          {t("pickButton")}
        </button>
      </form>
    );
  }

  return (
    <div className="flex flex-col items-start gap-3">
      {phase === "none" ? (
        <div className="flex flex-col gap-1 text-sm text-foreground">
          <p>{t("none")}</p>
          {none.unverified > 0 ? <p className="text-muted-foreground">{t("noneUnverified", { n: none.unverified })}</p> : null}
          {none.here > 0 ? <p className="text-muted-foreground">{t("noneHere", { n: none.here })}</p> : null}
          {none.elsewhere > 0 ? <p className="text-muted-foreground">{t("noneElsewhere", { n: none.elsewhere })}</p> : null}
        </div>
      ) : null}
      <ErrorText message={error} />
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className={secondaryButtonClass} onClick={() => void load()}>
          {t("tryAgain")}
        </button>
        <Link href="/locations/import" className={linkClass}>
          {t("openImport")}
        </Link>
        <Link href="/" className={linkClass}>
          {t("goHome")}
        </Link>
      </div>
    </div>
  );
}
