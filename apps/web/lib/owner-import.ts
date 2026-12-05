// OM3: the owner's first run. Pure helpers for /welcome (no core runtime import, so client components can use it).
import type { Available } from "./locations";

/** `moves`: another OpenGMB account holds it and this person's Google account manages it (FX13b). It is never set up without the person picking it. */
export type OwnerLocation = { accountName: string; locationName: string; title: string; addressSummary: string | null; moves?: true };

/**
 * What the first run does with the locations Google lists. A location counts when it can be imported (or moved here) and
 * is not known to be unverified. Exactly one: set it up with no screen. Several: ask which. None: say why.
 */
export type OwnerImportPlan =
  | { kind: "auto"; location: OwnerLocation }
  | { kind: "pick"; options: OwnerLocation[] }
  | { kind: "none"; unverified: number; here: number; elsewhere: number };

export function planOwnerImport(accounts: Available): OwnerImportPlan {
  const options: OwnerLocation[] = [];
  let unverified = 0;
  let here = 0; // active in this account already
  let elsewhere = 0; // held by another OpenGMB account
  for (const a of accounts) {
    for (const l of a.locations) {
      const importable = !l.alreadyImported || l.needsRelink || !!l.claim;
      if (!importable) {
        if (l.importedWorkspace) here++;
        else elsewhere++;
      }
      else if (l.hasVoiceOfMerchant === false) unverified++;
      else options.push({ accountName: a.accountName, locationName: l.locationName, title: l.title, addressSummary: l.addressSummary, ...(l.claim === "google" ? { moves: true as const } : {}) });
    }
  }
  // A move out of another account is never silent: even a single one is shown for the person to pick.
  if (options.length === 1 && !options[0]!.moves) return { kind: "auto", location: options[0]! };
  if (options.length > 0) return { kind: "pick", options };
  return { kind: "none", unverified, here, elsewhere };
}

/** The reply-rule question has three answers; 1 to 3 star reviews are never part of it (they always wait for a person). */
export const AUTO_REPLY_CHOICES = ["ask", "five", "four_five"] as const;
export type AutoReplyChoice = (typeof AUTO_REPLY_CHOICES)[number];
export const autoApproveMinStarsFor = (c: AutoReplyChoice): 4 | 5 | null => (c === "five" ? 5 : c === "four_five" ? 4 : null);

/** The tone answers. The English sentence is what the AI reads, whatever language the page is in. */
export const TONE_CHOICES = [
  { id: "warm", tone: "warm, friendly and personal" },
  { id: "professional", tone: "professional, polite and calm" },
  { id: "short", tone: "short, plain and to the point" },
] as const;
export type ToneId = (typeof TONE_CHOICES)[number]["id"];

/** A workspace needs a name of 1 to 100 characters; the business name comes from Google and can be long. */
export const clientNameFor = (title: string): string => title.trim().slice(0, 100) || "My business";

/** The cookie /welcome sets before it sends the person to Google, so the callback can bring them back here. */
export const WELCOME_COOKIE = "og_welcome";

/** "Pat Reviewer" -> "Pat": the first-reply step shows only the reviewer's first name. */
export const firstName = (n: string | null) => (n ?? "").trim().split(/\s+/)[0] ?? "";
export const excerpt = (s: string | null, n = 220) => ((s ?? "").length > n ? `${(s ?? "").slice(0, n).trimEnd()}...` : (s ?? ""));

type Res = { result: string; reason?: string; workspaceName?: string | null };
const WORKED = ["imported", "already_imported", "relinked", "reactivated"];
/**
 * What the first run says after the import job. ok: carry on. taken_over: carry on after a plain notice (the location was
 * moved from another account that had lost Google access). problem: `key` is a `locations.*` message with its values; each
 * conflict reason has its own wording.
 */
export type ImportOutcome =
  | { kind: "ok" }
  | { kind: "taken_over" }
  | { kind: "problem"; key: string; values: Record<string, string> };

export function importOutcome(results: Res[] | null): ImportOutcome {
  const rs = results ?? [];
  const bad = rs.find((r) => !WORKED.includes(r.result) && r.result !== "taken_over");
  if (bad) {
    const client = bad.workspaceName ?? "";
    if (bad.result === "conflict" && bad.reason === "lost_race") return { kind: "problem", key: "result_conflict_lost_race", values: {} };
    if (bad.result === "conflict" && bad.reason === "other_client") return { kind: "problem", key: "result_conflict_other_client", values: { client } };
    if (bad.result === "exists_inactive" && client) return { kind: "problem", key: "result_exists_inactive_in", values: { client } };
    return { kind: "problem", key: `result_${bad.result}`, values: {} };
  }
  return rs.some((r) => r.result === "taken_over") ? { kind: "taken_over" } : { kind: "ok" };
}

/**
 * Does Home send an owner to /welcome? A new account that never answered and has no client yet; an "own business" account with
 * no location at all (locations that exist but are inactive or were taken over leave Home reachable, so nobody is trapped).
 */
export function resumeWelcome(o: { accountKind: string | null; clients: number; locations: number }): boolean {
  if (o.accountKind === null) return o.clients === 0;
  return o.accountKind === "own_business" && o.locations === 0;
}
