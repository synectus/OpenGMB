import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, locations, memberships, organizations, profileSnapshots, workspaceReplySettings, reviewReplies, reviews, users, workspaces } from "@opengmb/db";
import { replyRestriction, replyRestrictions } from "./actions/aiReplies";
import { getWorkspaceReplySettings } from "./reviews/workspace-settings";
import { loadActor, type Actor } from "./actor";
import { executeAction } from "./executor";

// OM8: the batched reads Home's feed uses. Each must answer exactly what the single read answers, for the same person.
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
afterAll(() => sql.end());
const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const run = <T = never>(actor: Actor, name: string, input: unknown = {}) => executeAction(db, actor, name, input) as Promise<T>;

async function world() {
  const [org] = await db.insert(organizations).values({ name: `org-${uniq()}` }).returning();
  const orgId = org!.id;
  const [a, b] = await db.insert(workspaces).values([{ orgId, name: "A" }, { orgId, name: "B" }]).returning();
  const mkUser = async (role: "owner" | "client_viewer", workspaceId?: string) => {
    const id = `u-${uniq()}`;
    await db.insert(users).values({ id, name: "T", email: `${id}@example.test` });
    await db.insert(memberships).values({ orgId, userId: id, role, workspaceId });
    return loadActor(db, { userId: id, surface: "ui", actorType: "user" });
  };
  const owner = await mkUser("owner");
  const viewerA = await mkUser("client_viewer", a!.id);
  const loc = async (workspaceId: string, name: string, primaryCategory: string | null) =>
    (await db.insert(locations).values({ orgId, workspaceId, name, primaryCategory }).returning())[0]!;
  const review = async (l: { id: string; workspaceId: string }, draft: string | null) => {
    const at = new Date();
    const [r] = await db
      .insert(reviews)
      .values({ orgId, workspaceId: l.workspaceId, locationId: l.id, googleReviewName: `accounts/1/locations/1/reviews/${uniq()}`, starRating: 2, comment: "x", createTime: at, updateTime: at })
      .returning();
    if (draft) await db.insert(reviewReplies).values({ orgId, workspaceId: l.workspaceId, reviewId: r!.id, revision: 1, body: draft, status: "draft", createdBy: owner.userId, createdSurface: "ui" });
    return r!.id;
  };
  return { orgId, a: a!.id, b: b!.id, owner, viewerA, loc, review };
}

describe("reviewReplies.listMany", () => {
  it("answers what reviewReplies.list answers for each review, in one call", async () => {
    const w = await world();
    const la = await w.loc(w.a, "A1", "categories/gcid:bakery");
    const r1 = await w.review(la, "Draft one");
    const r2 = await w.review(la, null);
    const many = await run<{ items: { reviewId: string; revisions: unknown[]; review: unknown }[] }>(w.owner, "reviewReplies.listMany", { reviewIds: [r1, r2] });
    expect(many.items.map((i) => i.reviewId).sort()).toEqual([r1, r2].sort());
    for (const id of [r1, r2]) {
      const single = await run<{ revisions: unknown[]; review: unknown }>(w.owner, "reviewReplies.list", { reviewId: id });
      const got = many.items.find((i) => i.reviewId === id)!;
      expect({ revisions: got.revisions, review: got.review }).toEqual(single);
    }
    expect(many.items.find((i) => i.reviewId === r1)!.revisions).toHaveLength(1);
  });

  it("canary: a review outside the person's workspaces, or unknown, is left out, never shown", async () => {
    const w = await world();
    const mine = await w.review(await w.loc(w.a, "A1", null), "Mine");
    const theirs = await w.review(await w.loc(w.b, "B1", null), "Not for client A");
    const out = await run<{ items: { reviewId: string }[] }>(w.viewerA, "reviewReplies.listMany", {
      reviewIds: [mine, theirs, "00000000-0000-4000-8000-000000000000"],
    });
    expect(out.items.map((i) => i.reviewId)).toEqual([mine]);
    expect(JSON.stringify(out)).not.toContain("Not for client A");
  });

  it("refuses an empty list and more than 25", async () => {
    const w = await world();
    await expect(run(w.owner, "reviewReplies.listMany", { reviewIds: [] })).rejects.toThrow();
    await expect(run(w.owner, "reviewReplies.listMany", { reviewIds: Array.from({ length: 26 }, () => crypto.randomUUID()) })).rejects.toThrow();
  });
});

describe("aiVoice.restrictions", () => {
  it("another organization's location id is left out, with no error", async () => {
    const mine = await world();
    const theirs = await world();
    const theirLoc = await theirs.loc(theirs.a, "Theirs", "categories/gcid:bakery");
    const myLoc = await mine.loc(mine.a, "Mine", "categories/gcid:bakery");
    const out = await run<{ items: { locationId: string }[] }>(mine.owner, "aiVoice.restrictions", { locationIds: [theirLoc.id, myLoc.id] });
    expect(out.items.map((i) => i.locationId)).toEqual([myLoc.id]);
  });

  it("matches aiVoice.getLocation per location; unknown category is restricted; outside locations are left out", async () => {
    const w = await world();
    const bakery = await w.loc(w.a, "Bakery", "categories/gcid:bakery");
    const dentist = await w.loc(w.a, "Dentist", "categories/gcid:dentist");
    const none = await w.loc(w.a, "Unknown", null);
    const other = await w.loc(w.b, "Other", "categories/gcid:bakery");
    const out = await run<{ items: { locationId: string; restricted: boolean }[] }>(w.viewerA, "aiVoice.restrictions", { locationIds: [bakery.id, dentist.id, none.id, other.id] });
    expect(Object.fromEntries(out.items.map((i) => [i.locationId, i.restricted]))).toEqual({ [bakery.id]: false, [dentist.id]: true, [none.id]: true });
    for (const l of [bakery, dentist, none]) {
      const one = await run<{ restricted: boolean }>(w.owner, "aiVoice.getLocation", { locationId: l.id });
      expect(out.items.find((i) => i.locationId === l.id)!.restricted).toBe(one.restricted);
    }
  });
});

describe("replyRestrictions (the batch rule behind aiVoice.restrictions)", () => {
  it("gives exactly what replyRestriction gives, location by location: category column, newest snapshot, HIPAA workspace, no category", async () => {
    const w = await world();
    const bakery = await w.loc(w.a, "Bakery", "categories/gcid:bakery");
    const snapDentist = await w.loc(w.a, "Snapshot dentist", "categories/gcid:bakery");
    const snapAdditional = await w.loc(w.a, "Additional", "categories/gcid:bakery");
    const none = await w.loc(w.a, "None", null);
    const hipaaLoc = await w.loc(w.b, "In a HIPAA workspace", "categories/gcid:bakery");
    await db.update(workspaces).set({ hipaaCoveredEntity: true }).where(eq(workspaces.id, w.b));
    const snap = (loc: { id: string }, at: Date, primary: string, additional: string[] = []) =>
      db.insert(profileSnapshots).values({ orgId: w.orgId, locationId: loc.id, takenAt: at, source: "sync", hash: `h-${uniq()}`, data: { fields: { categories: { primaryCategory: { name: primary }, additionalCategories: additional.map((name) => ({ name })) } } } } as never);
    await snap(snapDentist, new Date(Date.now() - 1000), "categories/gcid:dentist");
    await snap(snapAdditional, new Date(), "categories/gcid:bakery", ["categories/gcid:dentist"]);
    // An older healthcare snapshot is superseded by a newer bakery one: the newest wins.
    const stale = await w.loc(w.a, "Superseded", null);
    await snap(stale, new Date(Date.now() - 5000), "categories/gcid:dentist");
    await snap(stale, new Date(), "categories/gcid:bakery");
    // Workspaces whose reply settings restrict: the legal-ethics pack, and a profile that is not "general".
    const legalWs = (await db.insert(workspaces).values({ orgId: w.orgId, name: "Legal" }).returning())[0]!;
    const profileWs = (await db.insert(workspaces).values({ orgId: w.orgId, name: "Profile" }).returning())[0]!;
    await db.insert(workspaceReplySettings).values([
      { orgId: w.orgId, workspaceId: legalWs.id, packs: ["legal_ethics"] },
      { orgId: w.orgId, workspaceId: profileWs.id, profile: "legal" },
    ] as never);
    const legalLoc = await w.loc(legalWs.id, "Legal", "categories/gcid:bakery");
    const profileLoc = await w.loc(profileWs.id, "Profile", "categories/gcid:bakery");
    const all = [bakery, snapDentist, snapAdditional, none, hipaaLoc, stale, legalLoc, profileLoc];
    const batch = await db.transaction((tx) => replyRestrictions(tx, all.map((l) => ({ id: l.id, orgId: l.orgId, workspaceId: l.workspaceId, primaryCategory: l.primaryCategory }))));
    for (const l of all) {
      const single = await db.transaction(async (tx) => replyRestriction(tx, l, l.workspaceId, await getWorkspaceReplySettings(tx, l.workspaceId)));
      expect(batch.get(l.id), l.name).toEqual(single);
    }
    expect(batch.get(bakery.id)!.restricted).toBe(false);
    expect(batch.get(snapDentist.id)!.restricted).toBe(true);
    expect(batch.get(snapAdditional.id)!.restricted).toBe(true);
    expect(batch.get(none.id)!.restricted).toBe(true);
    expect(batch.get(hipaaLoc.id)!.restricted).toBe(true);
    expect(batch.get(legalLoc.id)!.restricted).toBe(true);
    expect(batch.get(profileLoc.id)!.restricted).toBe(true);
  });
});
