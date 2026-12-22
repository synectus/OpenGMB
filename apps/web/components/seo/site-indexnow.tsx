"use client";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { seo_indexnow_setup, seo_indexnow_submit } from "../../app/_generated/actions";
import { buttonClass, ErrorText, inputClass, secondaryButtonClass } from "../ui";

type File = { host: string; fileName: string; fileUrl: string; fileContent: string };
type HostResult = { host: string; urlCount: number; outcome: string; status: number | null; keyFile: { fileUrl: string; fileContent: string; problem: "not_found" | "not_text" | "mismatch" | "unreachable" } | null; retryAfterSeconds: number | null };
type Submitted = { hosts: HostResult[]; skipped: { url: string; reason: string }[] };

const skippedCounts = (skipped: { reason: string }[]) => [...skipped.reduce((m, x) => m.set(x.reason, (m.get(x.reason) ?? 0) + 1), new Map<string, number>())];

/** IndexNow for one site: the key file to host, and a box to tell search engines which pages changed. Free; staff only. */
export function SiteIndexNow({ siteId, workspaceId }: { siteId: string; workspaceId: string }) {
  const t = useTranslations("seoKeywords");
  const [files, setFiles] = useState<File[] | null>(null);
  const [urls, setUrls] = useState("");
  const [result, setResult] = useState<Submitted | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function showKey() {
    setBusy(true);
    setError(null);
    const r = await seo_indexnow_setup({ siteId });
    setBusy(false);
    if (!r.ok) return setError(r.error.message);
    setFiles((r.data as { files: File[] }).files);
  }
  async function send() {
    const list = urls.split(/\s+/).filter(Boolean);
    if (list.length === 0) return setError(t("sites.indexnow.needUrls"));
    setBusy(true);
    setError(null);
    const r = await seo_indexnow_submit({ workspaceId, siteId, urls: list });
    setBusy(false);
    if (!r.ok) return setError(r.error.message);
    setResult(r.data as Submitted);
  }

  return (
    <section aria-label={t("sites.indexnow.title")} className="flex flex-col gap-3 rounded-panel border border-border bg-card p-4">
      <h3 className="font-display text-base font-bold text-foreground">{t("sites.indexnow.title")}</h3>
      <p className="text-sm text-muted-foreground">{t("sites.indexnow.intro")}</p>
      {files ? (
        <div className="flex flex-col gap-2 text-sm" data-testid="indexnow-files">
          <p className="text-foreground">{t("sites.indexnow.host")}</p>
          <ul className="flex flex-col gap-2">
            {files.map((f) => (
              <li key={f.host} className="flex flex-col gap-1 rounded-control border border-border p-3">
                <span className="break-all font-semibold text-foreground">{f.fileUrl}</span>
                <span className="text-muted-foreground">{t("sites.indexnow.content")}</span>
                <code className="break-all text-foreground">{f.fileContent}</code>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <div>
          <button type="button" className={secondaryButtonClass} disabled={busy} onClick={showKey}>
            {t("sites.indexnow.showKey")}
          </button>
        </div>
      )}
      <label className="flex flex-col gap-1 text-sm font-semibold text-foreground">
        {t("sites.indexnow.urls")}
        <textarea rows={4} value={urls} onChange={(e) => setUrls(e.target.value)} className={inputClass} />
        <span className="text-xs font-normal text-muted-foreground">{t("sites.indexnow.urlsHint")}</span>
      </label>
      <div>
        <button type="button" className={buttonClass} disabled={busy} onClick={send}>
          {busy ? t("sites.indexnow.sending") : t("sites.indexnow.send")}
        </button>
      </div>
      <ErrorText message={error} />
      {result && (
        <div role="status" className="flex flex-col gap-2 text-sm" data-testid="indexnow-result">
          <ul className="flex flex-col gap-2">
            {result.hosts.map((h) => (
              <li key={h.host} className="flex flex-col gap-1 rounded-control border border-border p-3">
                <span className="font-semibold text-foreground">
                  {h.host} ({t("sites.indexnow.pages", { count: h.urlCount })}): {t(`sites.indexnow.outcome.${h.outcome}`)}
                  {h.status !== null && ` (${h.status})`}
                </span>
                {h.keyFile && (
                  <span className="break-all text-muted-foreground">
                    {t("sites.indexnow.hostIt", { url: h.keyFile.fileUrl, content: h.keyFile.fileContent })} {t(`sites.indexnow.problem.${h.keyFile.problem}`)}
                  </span>
                )}
                {h.retryAfterSeconds !== null && <span className="text-muted-foreground">{t("sites.indexnow.retry", { seconds: h.retryAfterSeconds })}</span>}
              </li>
            ))}
          </ul>
          {skippedCounts(result.skipped).map(([reason, count]) => (
            <p key={reason} className="text-muted-foreground">
              {t(`sites.indexnow.skip.${reason}`, { count })}
            </p>
          ))}
        </div>
      )}
    </section>
  );
}
