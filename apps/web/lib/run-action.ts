import "server-only";
import { headers } from "next/headers";
import { CoreError, enrichErrorInfo, executeAction, forwardError, inputForReport, requireAuthenticatedUser, toErrorInfo } from "@opengmb/core";
import { getAuth, getDb, sessionActor } from "./auth";

export type ActionResult =
  { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } };

/**
 * The one place web server actions enter core: session -> requireAuthenticatedUser ->
 * sessionActor -> executeAction. The generated actions file only calls this.
 */
export async function runAction(name: string, input: unknown): Promise<ActionResult> {
  let email: string | undefined;
  let page: string | undefined;
  try {
    const h = await headers();
    page = h.get("referer") ?? undefined;
    const session = await getAuth().api.getSession({ headers: h });
    email = session?.user?.email;
    const { userId } = requireAuthenticatedUser(session);
    const db = getDb();
    const actor = await sessionActor(userId);
    return { ok: true, data: await executeAction(db, actor, name, input) };
  } catch (e) {
    if (e instanceof CoreError) return { ok: false, error: { code: e.code, message: e.message } };
    console.error(`[web] action ${name} failed`, e);
    // OBS2: this error is turned into a normal response, so Next never reports it. The tracker alone gets it (no email), tagged with the
    // action name. FX12: with the action's input, the page it was called from (a server action has no URL of its own) and who called it.
    // Not awaited: the lookups (org name, email) hit the database, which may be what failed, and the person must not wait for them.
    try {
      const info = toErrorInfo(e);
      const full = { ...info, action: name, input: inputForReport(name, info.input ?? input), method: "POST", ...(page ? { url: page } : {}), ...(email && !info.userEmail ? { userEmail: email } : {}) };
      void enrichErrorInfo(getDb(), full).then((i) => forwardError("web", i), () => forwardError("web", full));
    } catch {
      // reporting an error must never raise another one
    }
    return { ok: false, error: { code: "INTERNAL", message: "Internal error" } };
  }
}
