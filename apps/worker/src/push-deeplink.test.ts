import { generateKeyPairSync, randomInt } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { MockGoogleClient } from "@opengmb/core";
import { createDb, googleNotifications, locations, memberships, organizations, pushSubscriptions, reviews, users, workspaces } from "@opengmb/db";

// OM8: the push for a review opens that review with the reply box ready, and still carries no review text or reviewer name.
const sendNotification = vi.fn();
vi.mock("web-push", () => ({ default: { sendNotification: (...a: unknown[]) => sendNotification(...a) } }));
import { processGoogleNotification } from "./google-notification";

const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
afterAll(() => sql.end());
const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const TEXT = "my back pain was ignored by Dr Smith";
const NAME = "Reviewer Rhonda";
// Throwaway keys made for this run; nothing is read from the environment files and nothing is kept.
const keys = (() => {
  const jwk = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" });
  const b = (v: string) => Buffer.from(v, "base64url");
  return { publicKey: Buffer.concat([Buffer.from([4]), b(jwk.x!), b(jwk.y!)]).toString("base64url"), privateKey: jwk.d! };
})();

beforeEach(() => {
  sendNotification.mockReset();
  sendNotification.mockResolvedValue({ statusCode: 201 });
  vi.stubEnv("VAPID_PUBLIC_KEY", keys.publicKey);
  vi.stubEnv("VAPID_PRIVATE_KEY", keys.privateKey);
  vi.stubEnv("VAPID_SUBJECT", "mailto:ops@example.test");
});

async function world() {
  const n = `${Date.now()}${randomInt(100_000_000, 1_000_000_000)}`;
  const account = `accounts/7${n.slice(-8)}`;
  const locationName = `locations/7${n.slice(-10)}`;
  const [org] = await db.insert(organizations).values({ name: `org-${uniq()}` }).returning();
  const [ws] = await db.insert(workspaces).values({ orgId: org!.id, name: `w-${uniq()}` }).returning();
  const [loc] = await db
    .insert(locations)
    .values({ orgId: org!.id, workspaceId: ws!.id, name: "Push Clinic", googleAccountName: account, googleLocationId: locationName, importedAt: new Date() })
    .returning();
  const userId = `u-${uniq()}`;
  await db.insert(users).values({ id: userId, name: "T", email: `${userId}@example.test` });
  await db.insert(memberships).values({ orgId: org!.id, userId, role: "owner", workspaceId: null });
  await db.insert(pushSubscriptions).values({ orgId: org!.id, userId, endpoint: `https://fcm.googleapis.com/fcm/send/${uniq()}`, p256dh: "p", auth: "a" });
  const mock = new MockGoogleClient();
  const run = async (stars: "TWO" | "FIVE") => {
    const name = mock.addReview(account, locationName, { comment: TEXT, reviewerName: NAME, starRating: stars });
    const [g] = await db
      .insert(googleNotifications)
      .values({ orgId: org!.id, locationId: loc!.id, pubsubMessageId: `m-${uniq()}`, type: "NEW_REVIEW", resourceName: name, locationName, payload: { notificationType: "NEW_REVIEW" } })
      .returning();
    await processGoogleNotification(db, g!.id, { client: mock });
    const [row] = await db.select().from(reviews).where(eq(reviews.googleReviewName, name));
    return row!.id;
  };
  return { run };
}

describe("push links to the review (OM8)", () => {
  it.each(["TWO", "FIVE"] as const)("a new %s review: the tap opens that review with the reply box focused, and the payload has no review text or name", async (stars) => {
    const w = await world();
    const id = await w.run(stars);
    expect(sendNotification).toHaveBeenCalledTimes(1);
    const [, body, opts] = sendNotification.mock.calls[0]!;
    const payload = JSON.parse(body as string) as { title: string; url: string; tag: string };
    expect(payload.url).toBe(`/reviews?review=${id}&focus=reply`);
    expect(payload.title).toContain("Push Clinic");
    expect(body).not.toContain("back pain");
    expect(body).not.toContain("Rhonda");
    expect(opts).toMatchObject({ vapidDetails: { publicKey: keys.publicKey, privateKey: keys.privateKey } });
  });
});
