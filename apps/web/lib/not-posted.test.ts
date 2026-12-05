import { describe, expect, it } from "vitest";
import { notPostedRows, postAllPlan } from "./not-posted";

const item = (over: { status?: string; publishPending?: boolean; body?: string; googleReply?: string | null }) =>
  ({
    reply: {
      id: `r-${Math.random()}`,
      status: over.status ?? "approved",
      publishPending: over.publishPending ?? false,
      body: over.body ?? "Thank you for visiting, we hope to see you again soon.",
      approvedAt: "2026-11-01T00:00:00.000Z",
    },
    review: {
      workspaceName: "W",
      locationName: "L",
      rating: 5,
      reviewerDisplayName: "A",
      comment: "Great",
      googleReply: over.googleReply ?? null,
    },
  }) as never;

describe("not-posted list (OM1)", () => {
  it("canary: lists a legacy approved reply and skips none of a clean one", () => {
    const rows = notPostedRows([item({})]);
    expect(rows).toHaveLength(1);
    expect(postAllPlan(rows).post).toHaveLength(1);
  });
  it("leaves out replies that are already on their way", () => {
    expect(notPostedRows([item({ publishPending: true }), item({ status: "failed" })])).toEqual([]);
  });
  it("Post all skips notes and reviews already replied on Google, and counts why", () => {
    const rows = notPostedRows([
      item({}),
      item({ body: "Rules: no em dash.\nThanks for coming." }),
      item({ googleReply: "Thanks!" }),
    ]);
    const plan = postAllPlan(rows);
    expect(plan.post).toHaveLength(1);
    expect(plan.skipped).toEqual({ notes: 1, already_replied: 1 });
    expect(rows).toHaveLength(3);
  });
});
