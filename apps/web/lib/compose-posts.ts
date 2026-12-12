// TZ1: Compose saves one post per time zone (a post is one moment). This is the bookkeeping of which saved post
// belongs to which zone across saves, so a zone ticked, unticked and ticked again never leaves an orphan or a duplicate.

/** A post saved by this compose, by zone. `own`: made by this compose (not opened for editing). */
export type SavedPost = { id: string; status: string; own: boolean };
export type SavedByZone = Record<string, SavedPost>;
export type ZoneGroup = { zone: string; locationIds: string[] };

/** Statuses a draft can still be edited and submitted from. */
const OPEN = ["draft", "blocked"];
export const isOpen = (p: SavedPost) => OPEN.includes(p.status);

export type SavePlan = {
  /** Each group with the saved post to update, or null for a new post. A post already submitted is left alone (`skip`). */
  groups: (ZoneGroup & { id: string | null; skip: boolean })[];
  /** Posts of zones no longer picked that this compose made and nobody has submitted: cancelled when saving. */
  cancel: { zone: string; id: string }[];
};

/**
 * `originalId` is the post opened for editing: when its zone is no longer picked (or it was a mixed-zone post that
 * belongs to no single zone) it is reused for the first new zone instead of being left behind.
 */
export function planSave(groups: ZoneGroup[], saved: SavedByZone, originalId: string | null): SavePlan {
  const placed = groups.map((g) => saved[g.zone] ?? null);
  const orphanOriginal = originalId !== null && !placed.some((p) => p?.id === originalId);
  let reuse = orphanOriginal ? originalId : null;
  const out = groups.map((g, n) => {
    let id = placed[n]?.id ?? null;
    if (!id && reuse) {
      id = reuse;
      reuse = null;
    }
    return { ...g, id, skip: placed[n] ? !isOpen(placed[n]!) : false };
  });
  const cancel = Object.entries(saved)
    .filter(([zone, p]) => !groups.some((g) => g.zone === zone) && p.own && isOpen(p) && !out.some((g) => g.id === p.id))
    .map(([zone, p]) => ({ zone, id: p.id }));
  return { groups: out, cancel };
}

/**
 * The form locks when every picked zone's post has left the draft stage (waiting for approval, approved, scheduled or sent):
 * a zone whose post failed or was blocked stays editable and retryable.
 */
export function composeLocked(groups: ZoneGroup[], saved: SavedByZone): boolean {
  return groups.length > 0 && groups.every((g) => !!saved[g.zone] && !isOpen(saved[g.zone]!));
}

/** Something is left to do in a compose whose posts have all left the draft stage: a draft to cancel, or a zone with no post yet or still open. */
export function composeHasWork(groups: ZoneGroup[], saved: SavedByZone, originalId: string | null): boolean {
  const plan = planSave(groups, saved, originalId);
  return plan.cancel.length > 0 || plan.groups.some((g) => !g.skip);
}

/**
 * The saved posts after trying to cancel a dropped zone's draft. `error` null: it is gone. CONFLICT (the server says it
 * is no longer a draft): left as it is, never tried again. Any other error (network, permission): still there and still
 * cancellable, so the next save tries again.
 */
export function afterCancel(saved: SavedByZone, zone: string, error: string | null): SavedByZone {
  const next = { ...saved };
  if (error === null) delete next[zone];
  else if (error.startsWith("CONFLICT") && next[zone]) next[zone] = { ...next[zone]!, status: "left_as_is" };
  return next;
}
