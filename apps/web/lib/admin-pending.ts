import { createHmac, timingSafeEqual } from "node:crypto";

// FX13a: an admin control that needed a fresh 2FA code is refused, the admin enters the code, and comes back to the SAME form with what
// they typed. The typed values travel in a signed cookie (never the address). Pure logic here; the cookie itself is lib/admin-pending-server.ts.

export const PENDING_COOKIE = "admin_pending";
/** The step-up window is 10 minutes (core); the carried values live no longer than that. */
export const PENDING_TTL_MS = 10 * 60_000;
const MAX_FIELDS = 20;
const MAX_VALUE = 600;
const MAX_KEY = 100;
/** A cookie over about 4 KB is dropped by browsers; stay well under it. */
export const MAX_TOKEN = 3500;

/** The form that was refused (`key`), the account it was for (`orgId`, null for forms with none), and the non-secret values typed. */
export type Pending = { key: string; orgId: string | null; values: Record<string, string>; armed: boolean };
type Payload = Pending & { u: string; exp: number };

const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64url");
// Domain label: the same secret signs other things (sessions, hashed addresses); a value signed for one purpose never verifies as another.
const sign = (body: string, secret: string) => createHmac("sha256", secret).update(`admin_pending:v1.${body}`).digest();

/** The typed values of a submitted form. Framework fields (`$ACTION_...`) and files are left out. */
export function pickValues(form: FormData): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of form.entries()) {
    if (typeof v !== "string" || k.startsWith("$") || Object.keys(out).length >= MAX_FIELDS) continue;
    out[k] = v.slice(0, MAX_VALUE);
  }
  return out;
}

/** The signed cookie value, or null when it would not fit in a cookie (the form then comes back empty, with the generic notice). */
export function sealPending(p: Pending, userId: string, now: number, secret: string): string | null {
  if (p.key.length > MAX_KEY) return null;
  const body = b64(JSON.stringify({ ...p, u: userId, exp: now + PENDING_TTL_MS } satisfies Payload));
  const token = `${body}.${b64(sign(body, secret))}`;
  return token.length > MAX_TOKEN ? null : token;
}

/** The pending values for this admin, or null when missing, tampered with, for another admin, or expired. */
export function openPending(token: string | undefined, userId: string, now: number, secret: string): Pending | null {
  if (!token) return null;
  const [body, mac] = token.split(".");
  if (!body || !mac) return null;
  const want = sign(body, secret);
  const got = Buffer.from(mac, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  let p: Payload;
  try {
    p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Payload;
  } catch {
    return null;
  }
  if (p.u !== userId || typeof p.exp !== "number" || p.exp <= now) return null;
  return { key: p.key, orgId: p.orgId, values: p.values, armed: p.armed === true };
}

/** The values a form may show: only once the code was accepted, and only for the same form on the same account. */
export function pendingFor(p: Pending | null, key: string, orgId: string | null): Record<string, string> | null {
  return p && p.armed && p.key === key && p.orgId === orgId ? p.values : null;
}
