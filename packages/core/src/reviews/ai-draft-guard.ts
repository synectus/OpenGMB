import { and, inArray, isNotNull } from "drizzle-orm";
import { reviewReplies, type Db, type Tx } from "@opengmb/db";
import { reasoningLeak } from "../ai/clean-output";

/**
 * Read only, counts only: replies still waiting (draft, pending approval, approved, blocked) whose body fails the notes
 * check, whoever wrote them. Run it after a deploy to find drafts saved before the clean-text check existed. Prints no text.
 */
export async function countRepliesWithNotes(db: Db | Tx): Promise<{ inspected: number; flagged: number; flaggedIds: string[] }> {
  const rows = await db
    .select({ id: reviewReplies.id, body: reviewReplies.body })
    .from(reviewReplies)
    .where(and(inArray(reviewReplies.status, ["draft", "pending_approval", "approved", "blocked"]), isNotNull(reviewReplies.body)));
  const flaggedIds = rows.filter((r) => reasoningLeak(r.body)).map((r) => r.id);
  return { inspected: rows.length, flagged: flaggedIds.length, flaggedIds };
}
