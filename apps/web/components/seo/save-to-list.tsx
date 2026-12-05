"use client";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { seo_lists_save } from "../../app/_generated/actions";
import { listsHref } from "../../lib/seo-lists";
import { buttonClass, ErrorText, inputClass } from "../ui";

export type ListChoice = { id: string; name: string };

/** Saves the ticked keywords of a research result to a list of the same client and place, or to a new one. Free: the numbers are copied from the run, when there is one. */
export function SaveToList({
  workspaceId,
  runId,
  countryIso,
  city,
  locationId,
  lists,
  keywords,
}: {
  workspaceId: string;
  /** The research run the numbers are copied from; absent for keywords saved without numbers (the planner) or from elsewhere. */
  runId?: string;
  countryIso: string;
  city: string | null;
  locationId?: string;
  /** Lists of this workspace with the same country and city. */
  lists: ListChoice[];
  keywords: string[];
}) {
  const t = useTranslations("seoKeywords");
  const router = useRouter();
  const [listId, setListId] = useState("");
  const [newName, setNewName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState<{ listId: string; added: number } | null>(null);

  async function save() {
    setError(null);
    if (keywords.length === 0) return setError(t("save.pickRows"));
    if (!listId && !newName.trim()) return setError(t("save.needList"));
    setPending(true);
    const r = await seo_lists_save({
      workspaceId,
      ...(runId ? { fromRunId: runId } : {}),
      keywords,
      ...(newName.trim() ? { newList: { name: newName.trim(), countryIso: countryIso as never, city: city ?? undefined, locationId } } : { listId }),
    });
    setPending(false);
    if (!r.ok) return setError(r.error.message);
    setDone(r.data as { listId: string; added: number });
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-2 rounded-panel border border-border bg-card p-3" aria-label={t("save.toList")} role="group">
      <div className="flex flex-wrap items-end gap-3">
        {lists.length > 0 && (
          <label className="flex flex-col gap-1 text-sm font-semibold text-foreground">
            {t("save.chooseList")}
            <select value={listId} onChange={(e) => { setListId(e.target.value); setNewName(""); }} className={inputClass}>
              <option value="">{t("save.chooseList")}</option>
              {lists.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="flex flex-col gap-1 text-sm font-semibold text-foreground">
          {lists.length > 0 ? t("save.newList") : t("save.newListName")}
          <input value={newName} onChange={(e) => { setNewName(e.target.value); setListId(""); }} maxLength={80} placeholder={t("save.newListName")} className={inputClass} />
        </label>
        <button type="button" className={buttonClass} disabled={pending} onClick={save}>
          {pending ? t("save.saving") : t("save.toList")}
        </button>
      </div>
      <ErrorText message={error} />
      {done && (
        <p role="status" className="text-sm text-foreground">
          {t("save.done", { count: done.added })}{" "}
          <Link href={listsHref({ ws: workspaceId, list: done.listId })} className="font-semibold text-brand-text underline underline-offset-2">
            {t("save.seeList")}
          </Link>
        </p>
      )}
    </div>
  );
}
