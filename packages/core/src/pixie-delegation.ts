import type { Actor } from "./actor";

/**
 * Pixie Estudio (fork): delegated actions for the Pixie admin panel (estudiopixie.com.ar/admin).
 *
 * Upstream OpenGMB never lets an API token sync, approve or publish (Q33d, external-effects.ts): a signed-in person
 * does that in the web app. In this fork the person approves in Pixie instead, a separate app where the studio and its
 * partners sign in, and Pixie calls OpenGMB with its API token on that person's behalf.
 *
 * A token call runs one of PIXIE_DELEGATED_ACTIONS directly (no proposal, no "a person must approve in OpenGMB")
 * only when ALL of these hold:
 * - the token's id is listed in PIXIE_TRUSTED_TOKEN_IDS (comma separated, set by the server owner);
 * - the token is in full_autonomy mode (authorizeAction refuses approve and publish to any other token);
 * - the request names the person who approved it in Pixie (X-Acting-Person, an email; see apps/mcp/src/rest.ts).
 * Every such call adds an audit row `pixie.delegated_action` naming that person, next to the action's own rows.
 * Anything else (MCP clients, other tokens, a call without the person) keeps the upstream behaviour.
 */
export const PIXIE_DELEGATED_ACTIONS: ReadonlySet<string> = new Set([
  "reviews.sync",
  "reviewReplies.approve",
  "reviewReplies.publish",
  "posts.approve",
  "posts.schedule",
]);

export const ACTING_PERSON_HEADER = "x-acting-person";

const EMAIL = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;

/** The acting person's email from the header, lower-cased; undefined when missing or malformed. */
export function parseActingPerson(value: unknown): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return undefined;
  const email = raw.trim().toLowerCase();
  return email.length <= 254 && EMAIL.test(email) ? email : undefined;
}

export function trustedTokenIds(env: Record<string, string | undefined> = process.env): Set<string> {
  return new Set(
    (env.PIXIE_TRUSTED_TOKEN_IDS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/** True when this token call may run `name` directly on behalf of the person who approved it in Pixie. */
export function isPixieDelegation(
  actor: Actor,
  name: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    actor.actorType === "api_token" &&
    !!actor.apiTokenId &&
    actor.tokenMode === "full_autonomy" &&
    !!actor.actingPerson &&
    PIXIE_DELEGATED_ACTIONS.has(name) &&
    trustedTokenIds(env).has(actor.apiTokenId)
  );
}

/** What the audit row keeps of the input: ids and flags only, never free text. */
export function delegationInputSummary(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (/^(id|.*Ids?|acknowledgeWarnings|scheduledFor)$/.test(k)) out[k] = v;
  }
  return out;
}
