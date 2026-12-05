import "server-only";
import { cookies } from "next/headers";
import { openPending, PENDING_COOKIE, PENDING_TTL_MS, pickValues, sealPending, type Pending } from "./admin-pending";

function secret(): string {
  const s = process.env.BETTER_AUTH_SECRET;
  if (!s) throw new Error("BETTER_AUTH_SECRET is not set");
  return s;
}

const options = { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/admin", maxAge: PENDING_TTL_MS / 1000 } as const;

/** What to carry across the 2FA step for one admin form: its key, and the submitted form (the account comes from `orgId`). */
export type Resume = { key: string; form: FormData };

/** Remember a refused form for this admin. Not shown until the code is accepted (`armPending`). Only callable from a server action. */
export async function savePending(actor: { userId: string }, r: Resume): Promise<void> {
  const values = pickValues(r.form);
  const orgId = typeof values.orgId === "string" && values.orgId ? values.orgId : null;
  const p: Pending = { key: r.key, orgId, values, armed: false };
  const token = sealPending(p, actor.userId, Date.now(), secret());
  // Too big to carry: drop any older one and let the generic "nothing has been changed" notice speak.
  if (token) (await cookies()).set(PENDING_COOKIE, token, options);
  else await clearPending();
}

/** This admin's pending form, or null. Safe to call while rendering. */
export async function readPending(actor: { userId: string }): Promise<Pending | null> {
  return openPending((await cookies()).get(PENDING_COOKIE)?.value, actor.userId, Date.now(), secret());
}

/** The code was accepted: the form may now show what was typed, for 10 more minutes. */
export async function armPending(actor: { userId: string }): Promise<void> {
  const p = await readPending(actor);
  const token = p ? sealPending({ ...p, armed: true }, actor.userId, Date.now(), secret()) : null;
  if (token) (await cookies()).set(PENDING_COOKIE, token, options);
}

/** Used once: any admin control submitted afterwards clears it, whether it worked or not. */
export async function clearPending(): Promise<void> {
  (await cookies()).delete({ name: PENDING_COOKIE, path: "/admin" });
}
