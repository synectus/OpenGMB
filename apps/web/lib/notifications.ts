import "server-only";
import { NoMembershipError, executeAction, sanitizeMessage } from "@opengmb/core";
import { getDb, sessionActor } from "./auth";

export type BellItem = {
  id: string;
  kind: string;
  title: string;
  link: string | null;
  createdAt: string;
  readAt: string | null;
};
export type BellData = { unreadCount: number; items: BellItem[] };

/** The header bell's data, read through the same action the client uses. null = no bell. */
export async function bellDataFor(userId: string): Promise<BellData | null> {
  try {
    const db = getDb();
    const actor = await sessionActor(userId);
    return (await executeAction(db, actor, "notifications.list", { limit: 10 })) as BellData;
  } catch (e) {
    if (e instanceof NoMembershipError) return null; // no account: the layout shows a page for it, nothing to log
    // Several organizations without a chooser: render without a bell.
    console.warn("[web] notification bell unavailable", e instanceof Error ? sanitizeMessage(e.message) : e);
    return null;
  }
}
