"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import type { PostLanguage } from "@opengmb/core";
import {
  posts_cancel,
  posts_check,
  posts_createDraft,
  posts_submit,
  posts_updateDraft,
} from "../app/_generated/actions";
import {
  CTA_OPTIONS,
  NOTES,
  ctaOptionLabel,
  POST_TYPES,
  checkBadge,
  counter,
  ctaHint,
  editingLine,
  initialForm,
  languageGroups,
  packsLine,
  selectedText,
  sendTimeInstant,
  sendTimeProblem,
  sentBackLine,
  toContent,
  zoneGroups,
  type ComposeForm,
  type NoteKey,
} from "../lib/posts";
import { approvalsHref } from "../lib/approvals";
import { afterCancel, composeHasWork, composeLocked, planSave, type SavedByZone } from "../lib/compose-posts";
import { locationLabel } from "../lib/locations";
import { ProvenanceChip } from "./approvals/provenance-chip";
import { SchedulePicker } from "./schedule-picker";
import { useTimeFormat } from "./time-format-provider";
import { AiPostPanel } from "./posts/ai-post-panel";
import { PostImageField } from "./posts/post-image-field";
import { PostPreview } from "./posts/post-preview";
import { runCall, type PostData } from "./post-card";
import { Violations, type GuardrailResult } from "./reply-panel";
import { buttonClass, ErrorText, inputClass, linkClass, secondaryButtonClass } from "./ui";

const fieldLabel = "flex flex-col gap-1.5 text-[13px] font-semibold text-foreground";
const hint = "text-xs text-muted-foreground";
const smallButton =
  "inline-flex h-[30px] items-center rounded-control border border-input bg-card px-2.5 text-xs font-semibold text-foreground hover:bg-muted disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
const NOTE_CLASS = {
  good: "bg-good-bg text-good",
  bad: "bg-bad-bg text-bad",
  warn: "bg-warn-bg text-warn",
  info: "bg-info-bg text-info",
} as const;

/** `timeZone`: the zone this location's post times are read in (its own, else the client's). */
export type ComposerLocation = { id: string; title: string; timeZone: string; addressSummary?: string | null; phone?: string | null };

/**
 * Post editor for one workspace. posts.check runs ~500ms after each change; saving never needs a
 * clean check, submitting runs the real guardrails server-side. Fields the chosen type hides are
 * never sent (lib/posts.ts toContent).
 */
export function PostComposer({
  workspaceId,
  workspaceName,
  locations,
  languages,
  defaultLanguage,
  maxChars,
  maxImageBytes,
  prefill,
  post,
  canApprove = false,
  canFixZone = false,
}: {
  workspaceId: string;
  workspaceName: string;
  locations: ComposerLocation[];
  languages: readonly { code: PostLanguage; label: string }[];
  defaultLanguage: PostLanguage;
  maxChars: number;
  maxImageBytes: number;
  /** Starting values for a new post (a template or a library image); ignored when editing. */
  prefill?: Partial<ComposeForm>;
  post?: PostData;
  /** May approve posts: the primary button then posts (or schedules) in one step. */
  canApprove?: boolean;
  /** May change a location's time zone (owner, admin). */
  canFixZone?: boolean;
}) {
  const router = useRouter();
  const tp = useTranslations("posts");
  const workspaceZone = useTimeFormat().zone(workspaceId);
  const [form, setForm] = useState<ComposeForm>(() => ({
    ...initialForm(post, defaultLanguage, post?.timeZone ?? workspaceZone),
    ...(post ? {} : prefill),
  }));
  const [locationIds, setLocationIds] = useState(() => [
    ...new Set(post?.targets.map((t) => t.locationId) ?? []),
  ]);
  const [postId, setPostId] = useState(post?.id ?? null);
  // TZ1: a post is one moment, so locations in different time zones are saved as one post per zone, each at the same
  // local time. The post saved for each zone, by zone (lib/compose-posts.ts).
  // A post made for locations in different zones (over MCP, or before time zones) has one moment and no zone of its own:
  // until the time is changed, saving keeps that moment for every zone.
  const mixed = !!post && new Set(post.targets.map((t) => t.timeZone)).size > 1;
  const [timeTouched, setTimeTouched] = useState(false);
  const keepInstant = mixed && !timeTouched ? (post?.scheduledFor ?? null) : null;
  const [saved, setSaved] = useState<SavedByZone>(() =>
    post && !mixed ? { [post.timeZone]: { id: post.id, status: post.status, own: false } } : {},
  );
  const groups = zoneGroups(
    locations.filter((l) => locationIds.includes(l.id)),
    workspaceZone,
  );
  // While the opened post's own moment is kept, the picker reads it in the client's zone and says so.
  const zones = keepInstant ? [post!.timeZone] : groups.map((g) => g.zone);
  const [status, setStatus] = useState<string | null>(post?.status ?? null);
  const [checked, setChecked] = useState<GuardrailResult | null>(null);
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<NoteKey | null>(null);
  const [kept, setKept] = useState<string | null>(null);

  const set = <K extends keyof ComposeForm>(k: K, v: ComposeForm[K]) => {
    if (k === "sendAt") setTimeTouched(true);
    setForm((f) => ({ ...f, [k]: v }));
  };
  const submitted = composeLocked(groups, saved);
  const locked = busy || submitted;
  // Content is locked once every post is sent in, but the location boxes and Save stay usable while something is left to do.
  const canAct = !busy && (!submitted || composeHasWork(groups, saved, post?.id ?? null));
  const count = counter(form.summary, maxChars);
  const badge = checked ? checkBadge(tp, checked) : null;
  const hasWarnings = (checked?.violations ?? []).some((v) => v.severity === "warn");
  const t = form.topicType;
  const dated = t === "EVENT" || t === "OFFER";
  const { main, other } = languageGroups(languages);
  const titles = locations.filter((l) => locationIds.includes(l.id)).map((l) => l.title);

  // Live check, ~500ms after the last change. The key carries everything the check reads.
  const key = JSON.stringify([toContent(form), locationIds]);
  useEffect(() => {
    let stale = false;
    const [content, ids] = JSON.parse(key) as [ReturnType<typeof toContent>, string[]];
    const timer = setTimeout(async () => {
      const r = await runCall<GuardrailResult>(() =>
        posts_check({ workspaceId, ...content, ...(ids.length ? { locationIds: ids } : {}) }),
      );
      if (stale) return;
      if ("error" in r) setError(r.error);
      else setChecked(r.data);
    }, 500);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [key, workspaceId]);

  /**
   * Create the draft (one per time zone), or update it once it exists. `posted`: the posts to submit; `kept`: zones whose
   * post was already submitted, which keep that version (an edit here does not reach them); `notes`: drafts of zones no
   * longer picked that were left as they are. Null on a problem.
   */
  async function save(): Promise<{ posted: PostData[]; kept: string[]; notes: string[] } | null> {
    const plan = planSave(groups, saved, post?.id ?? null);
    // A zone whose post is already submitted is not touched, so its time is not checked either.
    for (const zone of keepInstant ? [post!.timeZone] : plan.groups.filter((g) => !g.skip).map((g) => g.zone)) {
      const timeProblem = sendTimeProblem(tp, form.sendAt, zone);
      if (timeProblem) {
        setError(timeProblem);
        return null;
      }
    }
    const next: SavedByZone = { ...saved };
    const out: PostData[] = [];
    const notes: string[] = [];
    // A zone no longer picked: its draft from this compose is cancelled, only while it is still a draft (the server checks:
    // a colleague may have submitted or approved it since), so nothing is left behind and nothing live is cancelled.
    for (const c of plan.cancel) {
      const r = await runCall<{ post: PostData }>(() => posts_cancel({ id: c.id, onlyIfOpen: true })).catch((e: unknown) => ({
        error: `ERROR: ${e instanceof Error ? e.message : "the request failed"}`,
      }));
      const error = "error" in r ? r.error : null;
      const after = afterCancel(next, c.zone, error);
      if (after[c.zone]) next[c.zone] = after[c.zone]!;
      else delete next[c.zone];
      if (error === null) continue;
      if (error.startsWith("CONFLICT")) notes.push(tp("comp.cancelLeft", { zone: c.zone, reason: error }));
      else notes.push(error);
    }
    for (const g of plan.groups) {
      if (g.skip) continue;
      const scheduledFor = keepInstant ?? sendTimeInstant(form.sendAt, g.zone);
      // An update sends null to clear a time saved earlier; a new post just has none.
      const body = {
        ...toContent(form),
        language: form.language,
        locationIds: g.locationIds.length ? g.locationIds : locationIds,
        ...(scheduledFor || g.id ? { scheduledFor } : {}),
      };
      const id = g.id;
      const r = await runCall<{ post: PostData }>(() =>
        id ? posts_updateDraft({ id, ...body }) : posts_createDraft({ workspaceId, ...body }),
      );
      if ("error" in r) {
        setError(r.error);
        setSaved(next);
        return null;
      }
      next[g.zone] = { id: r.data.post.id, status: r.data.post.status, own: next[g.zone]?.own ?? id === null };
      out.push(r.data.post);
    }
    for (const zone of Object.keys(next)) if (!groups.some((g) => g.zone === zone) && !next[zone]!.own) delete next[zone];
    setSaved(next);
    const first = out[0] ?? null;
    if (first) {
      setPostId(first.id);
      setStatus(first.status);
    }
    return { posted: out, kept: plan.groups.filter((g) => g.skip).map((g) => g.zone), notes };
  }

  /** What to tell the person about zones that were not saved: never "saved" for a save that changed nothing. */
  function keptText(r: { posted: PostData[]; kept: string[]; notes: string[] }): string | null {
    const parts = [...r.notes];
    if (r.kept.length) parts.unshift(r.posted.length === 0 ? tp("comp.nothingChanged") : tp("comp.keepsSubmitted", { zones: r.kept.join(", ") }));
    return parts.length ? parts.join(" ") : null;
  }

  async function saveDraft() {
    setBusy(true);
    setError(null);
    setNote(null);
    setKept(null);
    const r = await save();
    if (r) {
      setKept(keptText(r));
      if (r.posted.length > 0) setNote("saved");
    }
    setBusy(false);
  }

  async function submit() {
    setBusy(true);
    setError(null);
    setNote(null);
    setKept(null);
    const result = await save();
    const posted = result?.posted ?? [];
    if (result) setKept(keptText(result));
    if (result && posted.length > 0) {
      for (const p of posted) {
        const r = await runCall<{ outcome: string; post: PostData; result: GuardrailResult }>(() =>
          posts_submit({ id: p.id, acknowledgeWarnings: ack }),
        );
        if ("error" in r) {
          setError(r.error);
          break;
        }
        setChecked(r.data.result);
        setSaved((cur) => {
          const zone = Object.keys(cur).find((z) => cur[z]!.id === p.id);
          return zone ? { ...cur, [zone]: { ...cur[zone]!, status: r.data.post.status } } : cur;
        });
        if (p === posted[0]) setStatus(r.data.post.status);
        if (r.data.outcome === "blocked") {
          setNote("blocked");
          break;
        }
        if (r.data.outcome === "needs_acknowledgement") {
          setNote("ack");
          break;
        }
        if (p === posted[posted.length - 1]) {
          setNote("submitted");
          router.refresh();
        }
      }
    }
    setBusy(false);
  }

  /** Save, then submit with approveNow: core approves in the same step (it sends now, or at the time picked above). */
  async function postNow() {
    setBusy(true);
    setError(null);
    setNote(null);
    setKept(null);
    const result = await save();
    const posted = result?.posted ?? [];
    if (result) setKept(keptText(result));
    if (result && posted.length > 0) {
      for (const p of posted) {
        const r = await runCall<{ outcome: string; post: PostData; result: GuardrailResult }>(() =>
          posts_submit({ id: p.id, acknowledgeWarnings: ack, approveNow: true }),
        );
        if ("error" in r) {
          setError(r.error);
          break;
        }
        setChecked(r.data.result);
        setSaved((cur) => {
          const zone = Object.keys(cur).find((z) => cur[z]!.id === p.id);
          return zone ? { ...cur, [zone]: { ...cur[zone]!, status: r.data.post.status } } : cur;
        });
        if (p === posted[0]) setStatus(r.data.post.status);
        if (r.data.outcome === "blocked") {
          setNote("blocked");
          break;
        }
        if (r.data.outcome === "needs_acknowledgement") {
          setNote("ack");
          break;
        }
        if (p === posted[posted.length - 1]) {
          setNote(r.data.post.status === "scheduled" ? "scheduled" : "sent");
          router.refresh();
        }
      }
    }
    setBusy(false);
  }

  const noteShown = note ? NOTES[note] : null;
  return (
    <div className="flex flex-wrap items-start gap-5">
      <form
        aria-label={postId ? tp("comp.editForm") : tp("comp.newForm")}
        onSubmit={(e) => e.preventDefault()}
        className="flex min-w-0 flex-[999_1_560px] flex-col gap-4 rounded-panel border border-border bg-card p-5 shadow-card"
      >
        {status && <p className="text-sm text-muted-foreground">{editingLine(tp, status)}</p>}
        {post?.createdSurface === "mcp" && (
          <div className="flex flex-wrap items-center gap-2">
            <ProvenanceChip surface="mcp" name={null} />
            <span className={hint}>{tp("comp.checkRerun")}</span>
          </div>
        )}
        {status === "draft" && post?.rejectReason && (
          <p className="rounded-control border border-warn-border bg-warn-bg px-3 py-2 text-sm text-warn">
            {sentBackLine(tp, post.rejectedByName, post.rejectReason)}
          </p>
        )}

        <div className="flex flex-wrap gap-3">
          {/* Plan 2C adds "Start from a template" before this field. */}
          <label className={`${fieldLabel} flex-[1_1_200px]`}>
            {tp("comp.language")}
            <select
              className={inputClass}
              value={form.language}
              disabled={locked}
              onChange={(e) => set("language", e.target.value as PostLanguage)}
            >
              {main.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
              <optgroup label={tp("comp.otherLanguages")}>
                {other.map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.label}
                  </option>
                ))}
              </optgroup>
            </select>
          </label>
        </div>

        <div className="flex flex-col gap-1.5">
          <span className="text-[13px] font-semibold text-foreground">{tp("common.postType")}</span>
          <div
            role="tablist"
            aria-label={tp("common.postType")}
            className="flex flex-wrap gap-0.5 self-start rounded-[11px] bg-secondary p-[3px]"
          >
            {POST_TYPES.map((pt) => (
              <button
                key={pt.key}
                type="button"
                role="tab"
                aria-selected={t === pt.key}
                disabled={locked}
                onClick={() => set("topicType", pt.key)}
                className={`h-9 rounded-lg px-3.5 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring ${
                  t === pt.key ? "bg-card font-bold shadow-card" : "font-medium"
                }`}
              >
                {tp(`type.${pt.key}`)}
              </button>
            ))}
          </div>
        </div>

        {t === "ALERT" && (
          <div className="flex flex-col gap-2">
            <label className={fieldLabel}>
              {tp("comp.alertType")}
              <select className={inputClass} value="COVID_19" disabled>
                <option value="COVID_19">COVID-19 (COVID_19)</option>
              </select>
            </label>
            <p
              role="note"
              className="rounded-control border border-warn-border bg-warn-bg px-3 py-2 text-sm text-warn"
            >
              {tp("comp.alertCovid")}
            </p>
          </div>
        )}

        <label className={fieldLabel}>
          {tp("comp.summary")}
          <textarea
            rows={6}
            className={`${inputClass} font-normal leading-[22px] ${count.over ? "border-bad" : ""}`}
            value={form.summary}
            disabled={locked}
            onChange={(e) => set("summary", e.target.value)}
          />
        </label>
        <div className="-mt-2 flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
          <span>
            {tp("comp.noPhone")}
          </span>
          <span
            aria-live="polite"
            className={`font-semibold tabular-nums ${count.over ? "text-bad" : "text-foreground"}`}
          >
            {count.text}
          </span>
        </div>

        {!post && (
          <AiPostPanel
            workspaceId={workspaceId}
            locations={locations}
            locationIds={locationIds}
            disabled={locked}
            hasText={form.summary.trim() !== ""}
            onWrite={(text) => setForm((f) => ({ ...f, topicType: "STANDARD", summary: text }))}
          />
        )}

        {dated && (
          <fieldset className="grid gap-3 rounded-panel border border-border p-3.5 sm:grid-cols-2">
            <legend className="px-1.5 text-[13px] font-semibold text-foreground">
              {t === "OFFER" ? tp("comp.offer") : tp("comp.event")}
            </legend>
            <label className={`${fieldLabel} sm:col-span-2`}>
              {tp("comp.title")}
              <input
                className={inputClass}
                value={form.title}
                disabled={locked}
                onChange={(e) => set("title", e.target.value)}
              />
            </label>
            <label className={fieldLabel}>
              {tp("comp.startDate")}
              <input
                type="date"
                className={inputClass}
                value={form.startDate}
                disabled={locked}
                onChange={(e) => set("startDate", e.target.value)}
              />
            </label>
            <label className={fieldLabel}>
              {tp("comp.startTime")}
              <input
                type="time"
                className={inputClass}
                value={form.startTime}
                disabled={locked}
                onChange={(e) => set("startTime", e.target.value)}
              />
            </label>
            <label className={fieldLabel}>
              {tp("comp.endDate")}
              <input
                type="date"
                className={inputClass}
                value={form.endDate}
                disabled={locked}
                onChange={(e) => set("endDate", e.target.value)}
              />
            </label>
            <label className={fieldLabel}>
              {tp("comp.endTime")}
              <input
                type="time"
                className={inputClass}
                value={form.endTime}
                disabled={locked}
                onChange={(e) => set("endTime", e.target.value)}
              />
            </label>
            <span className={`${hint} sm:col-span-2`}>
              {tp("comp.timesHint")}
            </span>
            {t === "OFFER" && (
              <>
                <label className={fieldLabel}>
                  {tp("common.couponCode")}
                  <input
                    className={inputClass}
                    value={form.couponCode}
                    disabled={locked}
                    onChange={(e) => set("couponCode", e.target.value)}
                  />
                </label>
                <label className={fieldLabel}>
                  {tp("common.redeemUrl")}
                  <input
                    type="url"
                    className={inputClass}
                    value={form.redeemOnlineUrl}
                    disabled={locked}
                    onChange={(e) => set("redeemOnlineUrl", e.target.value)}
                  />
                </label>
                <label className={`${fieldLabel} sm:col-span-2`}>
                  {tp("common.terms")}
                  <textarea
                    rows={2}
                    className={inputClass}
                    value={form.termsConditions}
                    disabled={locked}
                    onChange={(e) => set("termsConditions", e.target.value)}
                  />
                </label>
              </>
            )}
          </fieldset>
        )}

        <div className="flex flex-wrap gap-3">
          <label className={`${fieldLabel} flex-[1_1_200px]`}>
            {tp("common.callToAction")}
            <select
              className={inputClass}
              value={form.ctaType}
              disabled={locked}
              onChange={(e) => set("ctaType", e.target.value)}
            >
              {CTA_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {ctaOptionLabel(tp, o.value)}
                </option>
              ))}
            </select>
          </label>
          {form.ctaType !== "none" && form.ctaType !== "CALL" && (
            <label className={`${fieldLabel} flex-[2_1_280px]`}>
              {tp("common.buttonUrl")}
              <input
                type="url"
                className={inputClass}
                value={form.ctaUrl}
                disabled={locked}
                onChange={(e) => set("ctaUrl", e.target.value)}
              />
            </label>
          )}
        </div>
        <span className={`-mt-2 ${hint}`}>{ctaHint(tp, form.ctaType)}</span>
        {t === "OFFER" && (
          <span className={hint}>
            {tp("comp.offerCtaNote")}
          </span>
        )}

        {t === "ALERT" ? (
          <p className={hint}>
            {tp("comp.alertHidden")}
          </p>
        ) : (
          <PostImageField
            workspaceId={workspaceId}
            value={form.image?.sourceUrl ?? ""}
            onChange={(url) => set("image", url ? { sourceUrl: url } : null)}
            locationNames={titles}
            maxBytes={maxImageBytes}
            disabled={locked}
          />
        )}

        <fieldset className="flex flex-col gap-2.5 rounded-panel border border-border p-3.5">
          <legend className="px-1.5 text-[13px] font-semibold text-foreground">{tp("comp.locations")}</legend>
          <div className="flex flex-wrap items-center gap-2.5 text-[13px]">
            <strong>{selectedText(tp, locationIds.length, locations.length)}</strong>
            <button
              type="button"
              className={smallButton}
              disabled={locked}
              onClick={() => setLocationIds(locations.map((l) => l.id))}
            >
              {tp("comp.selectAll")}
            </button>
            <button
              type="button"
              className={smallButton}
              disabled={locked}
              onClick={() => setLocationIds([])}
            >
              {tp("common.clear")}
            </button>
            <span className="ml-auto text-muted-foreground">
              {tp("comp.ownCopy")}
            </span>
          </div>
          <div className="grid gap-2 sm:grid-cols-3">
            {locations.map((l) => {
              const on = locationIds.includes(l.id);
              return (
                <label
                  key={l.id}
                  className={`flex min-h-11 items-center gap-2.5 rounded-control border px-3 text-sm font-medium ${
                    on ? "border-brand bg-brand-tint" : "border-border bg-card"
                  }`}
                >
                  <input
                    type="checkbox"
                    className="size-[18px] accent-primary"
                    checked={on}
                    disabled={!canAct}
                    onChange={(e) =>
                      setLocationIds((ids) =>
                        e.target.checked ? [...ids, l.id] : ids.filter((x) => x !== l.id),
                      )
                    }
                  />
                  {locationLabel(l)}
                </label>
              );
            })}
          </div>
        </fieldset>

        <div className="flex flex-col gap-1.5 rounded-panel border border-border p-3.5">
          <SchedulePicker
            label={tp("comp.sendTime")}
            value={form.sendAt}
            onChange={(v) => set("sendAt", v)}
            workspaceId={workspaceId}
            zones={zones}
            fixLocationId={groups[0]?.locationIds[0] ?? null}
            canFixZone={canFixZone}
            disabled={locked}
            clearable
          />
          {keepInstant && <span className={hint}>{tp("comp.mixedKeep")}</span>}
          {groups.length > 1 && !keepInstant && <span className={hint}>{tp("comp.splitNote", { count: groups.length })}</span>}
          <span className={hint}>
            {tp("comp.sendTimeHint")}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3.5">
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={!canAct || locationIds.length === 0}
            onClick={saveDraft}
          >
            {tp("comp.saveDraft")}
          </button>
          <button
            type="button"
            className={canApprove ? secondaryButtonClass : buttonClass}
            disabled={!canAct || locationIds.length === 0}
            onClick={submit}
          >
            {tp("comp.submit")}
          </button>
          {canApprove && (
            <button
              type="button"
              className={buttonClass}
              disabled={!canAct || locationIds.length === 0}
              onClick={postNow}
            >
              {form.sendAt ? tp("comp.schedule") : tp("comp.postNow")}
            </button>
          )}
          {locationIds.length === 0 && !submitted && (
            <span className={hint}>{tp("comp.tickOne")}</span>
          )}
          <Link href={approvalsHref({ tab: "post", ws: workspaceId })} className={`ml-auto ${linkClass}`}>
            {tp("comp.openQueue")}
          </Link>
        </div>
        {noteShown && (
          <p
            role="status"
            className={`rounded-control px-3 py-2 text-sm ${NOTE_CLASS[noteShown.tone]}`}
          >
            {tp(`note.${note}`)}
          </p>
        )}
        {kept && (
          <p role="status" className="rounded-control bg-warn-bg px-3 py-2 text-sm text-warn">
            {kept}
          </p>
        )}
        <ErrorText message={error} />
      </form>

      <aside className="flex min-w-0 flex-[1_1_340px] flex-col gap-4">
        {!submitted && (
          <section
            aria-label={tp("comp.check")}
            className={`flex flex-col gap-2.5 rounded-panel border bg-card p-4 ${
              badge?.tone === "bad" ? "border-bad-border" : "border-border"
            }`}
          >
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-display text-[17px] font-bold text-foreground">{tp("comp.check")}</h2>
              {badge && (
                <span
                  className={`inline-flex h-[22px] items-center rounded-full px-2.5 text-xs font-bold ${
                    badge.tone === "bad" ? "bg-bad-bg text-bad" : "bg-warn-bg text-warn"
                  }`}
                >
                  {badge.text}
                </span>
              )}
              <span className="ml-auto text-xs text-muted-foreground">{tp("comp.checkedAsYouType")}</span>
            </div>
            {checked ? (
              <Violations result={checked} showMatches />
            ) : (
              <p role="status" className="text-sm text-muted-foreground">
                {tp("comp.checking")}
              </p>
            )}
            {checked && <p className={hint}>{packsLine(tp, checked.packs, workspaceName)}</p>}
            {hasWarnings && (
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={ack}
                  disabled={locked}
                  onChange={(e) => setAck(e.target.checked)}
                />
                {tp("common.ackWarnings")}
              </label>
            )}
          </section>
        )}
        <PostPreview workspaceName={workspaceName} locationTitles={titles} form={form} />
        <div className="flex items-start gap-3 rounded-panel border border-agent-border bg-agent-bg px-3.5 py-3 text-[13px] text-agent">
          <span className="flex-1">
            {tp.rich("comp.agentTip", {
              link: (chunks) => (
                <Link href="/agents" className="font-bold underline underline-offset-2">
                  {chunks}
                </Link>
              ),
            })}
          </span>
        </div>
      </aside>
    </div>
  );
}
