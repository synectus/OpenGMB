// Client-safe: the shape of one row of the "Approved, not posted" list (lib/not-posted.ts builds it on the server).
export type LegacySkip = "notes" | "already_replied";

export type NotPostedRow = {
  replyId: string;
  workspaceName: string;
  locationName: string;
  rating: number | null;
  reviewer: string | null;
  review: string | null;
  reply: string;
  /** When the reply was approved (ISO), for its age. */
  approvedAt: string | null;
  /** Why "Post all" leaves it for a person to look at; null = it goes out with "Post all". */
  skip: LegacySkip | null;
};
