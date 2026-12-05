"use client";
import { useTranslations } from "next-intl";
import { useState, useSyncExternalStore } from "react";

const WIDE = "(min-width: 768px)";
const subscribeWide = (cb: () => void) => {
  const m = window.matchMedia(WIDE);
  m.addEventListener("change", cb);
  return () => m.removeEventListener("change", cb);
};

/**
 * FX14: the AI's own notes on why it wrote a draft this way (what it used, kept or left out). Shown under the draft; never
 * saved or posted. Collapsed on a phone, open from tablet width up. Renders nothing when there are no notes.
 */
export function WhyThisDraft({ notes }: { notes: string[] }) {
  const t = useTranslations("common");
  const wide = useSyncExternalStore(subscribeWide, () => window.matchMedia(WIDE).matches, () => false);
  // Until the person opens or closes it themselves, it follows the screen width.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? wide;
  if (notes.length === 0) return null;
  return (
    <details
      open={open}
      onToggle={(e) => setChosen(e.currentTarget.open)}
      className="rounded-lg border border-border px-3 py-2 text-xs text-muted-foreground"
    >
      <summary className="cursor-pointer font-semibold text-foreground">{t("whyThisDraft.title")}</summary>
      <ul className="mt-1 flex list-disc flex-col gap-0.5 pl-4">
        {notes.map((n) => (
          <li key={n}>{n}</li>
        ))}
      </ul>
      <p className="mt-1">{t("whyThisDraft.hint")}</p>
    </details>
  );
}
