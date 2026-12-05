import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { requireAuthenticatedUser } from "@opengmb/core";
import { getAuth } from "../../../../lib/auth";
import { WELCOME_COOKIE } from "../../../../lib/owner-import";

/**
 * OM3: "Continue with Google" on /welcome arms a short-lived cookie that the Google callback reads to bring the person back
 * to /welcome. Set here, not in the browser's JavaScript, so it is HttpOnly, SameSite=Lax and Secure on https; the callback
 * deletes it on use, and it expires after ten minutes.
 */
export async function POST() {
  const session = await getAuth().api.getSession({ headers: await headers() });
  try {
    requireAuthenticatedUser(session);
  } catch {
    return NextResponse.json({ error: "Sign in first" }, { status: 401, headers: { "cache-control": "no-store" } });
  }
  const res = NextResponse.json({ ok: true }, { headers: { "cache-control": "no-store" } });
  res.cookies.set(WELCOME_COOKIE, "1", { httpOnly: true, sameSite: "lax", secure: (process.env.BETTER_AUTH_URL ?? "").startsWith("https:"), path: "/", maxAge: 600 });
  return res;
}
