import { locations_importStatus } from "../app/_generated/actions";

export type ImportResult = { locationName: string; result: string; workspaceName?: string | null; reason?: string };

const POLL_MS = 1500;
const POLL_TRIES = 40;

export type ImportPoll =
  | { state: "done"; results: ImportResult[] | null }
  | { state: "failed"; error: string }
  | { state: "error"; error: { code: string; message: string } }
  | { state: "timeout" };

/** Waits for an import job to finish. The one poller: the import page and the owner first run both use it. */
export async function pollImport(importId: string): Promise<ImportPoll> {
  for (let i = 0; i < POLL_TRIES; i++) {
    await new Promise((res) => setTimeout(res, POLL_MS));
    const s = await locations_importStatus({ importId });
    if (!s.ok) return { state: "error", error: s.error };
    const d = s.data as { status: string; results: ImportResult[] | null; error: string | null };
    if (d.status === "done") return { state: "done", results: d.results };
    if (d.status === "failed") return { state: "failed", error: d.error ?? "" };
  }
  return { state: "timeout" };
}
