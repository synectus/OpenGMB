// FX13a: pure logic for the select-and-act bar on the Locations list. No React, no core runtime imports: client components use it.
// "Remove" is locations.setStatus inactive, asked first with the warning. There is no separate unconfirmed Deactivate in bulk: it would be the same call.

export type BulkRow = { id: string; name: string; status: "active" | "inactive" };
export type BulkAction = "activate" | "remove";
export type BulkResultCode = "updated" | "unchanged" | "conflict" | "not_found";
export type BulkResult = { locationId: string; result: BulkResultCode };

/** The most locations one setStatus call takes (core: locations.setStatus). */
export const BULK_MAX = 100;

/** Select all on the current page, or clear them when every row of the page is already selected. */
export function toggleAll(pageIds: string[], selected: ReadonlySet<string>): Set<string> {
  const all = pageIds.length > 0 && pageIds.every((id) => selected.has(id));
  return all ? new Set([...selected].filter((id) => !pageIds.includes(id))) : new Set([...selected, ...pageIds]);
}

export const toggleOne = (id: string, selected: ReadonlySet<string>): Set<string> => {
  const next = new Set(selected);
  if (!next.delete(id)) next.add(id);
  return next;
};

/**
 * Which buttons apply to the selection, with the ids each one would change: Activate acts on the selected inactive locations,
 * Remove on the selected active ones. A button with nothing to act on is left out.
 */
export function bulkActions(rows: BulkRow[], selected: ReadonlySet<string>): { action: BulkAction; ids: string[] }[] {
  const picked = rows.filter((r) => selected.has(r.id));
  const inactive = picked.filter((r) => r.status === "inactive").map((r) => r.id);
  const active = picked.filter((r) => r.status === "active").map((r) => r.id);
  return [
    ...(inactive.length > 0 ? [{ action: "activate" as const, ids: inactive }] : []),
    ...(active.length > 0 ? [{ action: "remove" as const, ids: active }] : []),
  ];
}

export const targetStatus = (a: BulkAction): "active" | "inactive" => (a === "activate" ? "active" : "inactive");

/** How many of each result a batch had. */
export function tally(results: BulkResult[]): Record<BulkResultCode, number> {
  const out: Record<BulkResultCode, number> = { updated: 0, unchanged: 0, conflict: 0, not_found: 0 };
  for (const r of results) out[r.result] += 1;
  return out;
}

/** Selected ids that are still on the page after a refresh (a changed filter or page drops the rest). */
export const keepVisible = (selected: ReadonlySet<string>, pageIds: string[]): Set<string> =>
  new Set([...selected].filter((id) => pageIds.includes(id)));
