"use client";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { onboarding_update } from "../../app/_generated/actions";
import { ErrorText } from "../ui";

const card =
  "flex min-h-(--control-h) flex-col items-start gap-1 rounded-panel border border-input bg-card p-4 text-left hover:bg-muted disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring";

/** Step 1: who the account is for. "Own business" turns on the owner layout; clients goes to today's first run. */
export function KindStep() {
  const t = useTranslations("welcome.kind");
  const router = useRouter();
  const [pending, setPending] = useState<"own_business" | "agency" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function choose(kind: "own_business" | "agency") {
    setPending(kind);
    setError(null);
    const r = await onboarding_update({ accountKind: kind });
    if (!r.ok) {
      setPending(null);
      return setError(r.error.message);
    }
    if (kind === "agency") router.push("/");
    else router.refresh();
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <button type="button" className={card} disabled={pending !== null} onClick={() => void choose("own_business")}>
          <strong className="text-foreground">{pending === "own_business" ? t("saving") : t("own.title")}</strong>
          <span className="text-sm text-muted-foreground">{t("own.text")}</span>
        </button>
        <button type="button" className={card} disabled={pending !== null} onClick={() => void choose("agency")}>
          <strong className="text-foreground">{pending === "agency" ? t("saving") : t("agency.title")}</strong>
          <span className="text-sm text-muted-foreground">{t("agency.text")}</span>
        </button>
      </div>
      <ErrorText message={error} />
    </div>
  );
}
