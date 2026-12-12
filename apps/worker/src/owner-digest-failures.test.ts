import { afterAll, describe, expect, it, vi } from "vitest";
import { createDb, locations, memberships, notifications, organizations, reviews, users, workspaces } from "@opengmb/db";
import { ownerEmail, runDigest, type EmailMessage } from "./digest";
import { ownerReviewRows } from "./owner-digest";

// OM8: when the owner-email lookups fail, nobody loses a digest: the usual email goes out, and a location whose restriction is unknown is treated as restricted.
const ownerFeedOrgs = vi.hoisted(() => vi.fn());
vi.mock("./owner-digest", async (orig) => {
  const actual = await orig<typeof import("./owner-digest")>();
  ownerFeedOrgs.mockImplementation(actual.ownerFeedOrgs);
  return { ...actual, ownerFeedOrgs };
});

const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
afterAll(() => sql.end());
const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const NOW = new Date("2026-12-07T13:00:00.000Z");

async function world() {
  const [org] = await db.insert(organizations).values({ name: `org-${uniq()}`, accountKind: "own_business" }).returning();
  const [ws] = await db.insert(workspaces).values({ orgId: org!.id, name: `ws-${uniq()}` }).returning();
  const [loc] = await db.insert(locations).values({ orgId: org!.id, workspaceId: ws!.id, name: "Maple Bakery", primaryCategory: "categories/gcid:bakery" }).returning();
  const userId = `u-${uniq()}`;
  await db.insert(users).values({ id: userId, name: "T", email: `${userId}@example.test` });
  await db.insert(memberships).values({ orgId: org!.id, userId, role: "owner", workspaceId: null });
  const at = new Date(NOW.getTime() - 3 * 3600_000);
  const [r] = await db.insert(reviews).values({ orgId: org!.id, workspaceId: ws!.id, locationId: loc!.id, googleReviewName: `accounts/1/locations/2/reviews/${uniq()}`, reviewerDisplayName: "Pat Lee", starRating: 1, comment: "x", createTime: at, updateTime: at }).returning();
  await db.insert(notifications).values({ orgId: org!.id, userId, kind: "review.negative", title: "t", link: null, sourceType: "review", sourceId: `${r!.id}:${at.toISOString()}`, createdAt: at });
  return { org: org!.id, userId, reviewId: r!.id };
}

describe("owner digest lookup failures", () => {
  it("ownerFeedOrgs failing: the digest still goes out, as the usual email", async () => {
    const w = await world();
    ownerFeedOrgs.mockRejectedValueOnce(new Error("boom"));
    const sent: EmailMessage[] = [];
    await runDigest(db, { sendEmail: async (m) => void sent.push(m), apiKey: "re_test", from: "OpenGMB <n@example.test>", appUrl: "https://app.example.test", now: () => NOW, orgIds: [w.org] });
    const mine = sent.filter((m) => m.to === `${w.userId}@example.test`);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.subject).toBe("OpenGMB: 1 new notification");
  });

  it("ownerEmail: a lookup that throws gives null (the usual email), not an error", async () => {
    const broken = { select() { throw new Error("db down"); } } as never;
    await expect(ownerEmail(broken, { orgId: "o", items: [{ kind: "review.negative" }], refs: [{ orgId: "o", reviewId: crypto.randomUUID() }] }, "https://app.example.test")).resolves.toBeNull();
  });

  it("a restriction lookup that fails marks every location restricted, so no name or stars could reach the email", async () => {
    const w = await world();
    const flaky = new Proxy(db, {
      get(t, k, r) {
        if (k === "transaction") return () => Promise.reject(new Error("tx failed"));
        const v = Reflect.get(t, k, r);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const rows = await ownerReviewRows(flaky, w.org, [{ orgId: w.org, reviewId: w.reviewId }]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.restricted).toBe(true);
  });
});
