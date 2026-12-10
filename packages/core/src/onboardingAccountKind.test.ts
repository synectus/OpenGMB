import { afterAll, describe, expect, it } from "vitest";
import { and, eq, isNotNull } from "drizzle-orm";
import { createDb, memberships, organizations, users, workspaces } from "@opengmb/db";
import { loadActor } from "./actor";
import { MockGoogleClient } from "./google/mock-client";
import { codeOf, makeKit } from "./testkit";

// OM3: onboarding.get / onboarding.update carry the sign-up answer organizations.account_kind.
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql: pg } = createDb(url);
const kit = makeKit(db, new MockGoogleClient());
const { run } = kit;
afterAll(async () => {
  await kit.deactivateAll();
  await pg.end();
});

type Out = { accountKind: "own_business" | "agency" | null };
const column = async (orgId: string) =>
  (await db.select({ k: organizations.accountKind }).from(organizations).where(eq(organizations.id, orgId)))[0]!.k;

/** The test org starts with two clients (A, B); own_business is only allowed with at most one, so drop B first. */
const oneClient = async (o: Awaited<ReturnType<typeof kit.makeOrg>>) => {
  await db.delete(memberships).where(and(eq(memberships.orgId, o.orgId), eq(memberships.workspaceId, o.b))); // client members of B
  await db.delete(workspaces).where(eq(workspaces.id, o.b));
};
const adminOf = async (orgId: string) => {
  const id = `u-admin-${Math.random().toString(36).slice(2)}`;
  await db.insert(users).values({ id, name: "Admin", email: `${id}@example.test` });
  await db.insert(memberships).values({ orgId, userId: id, role: "admin" });
  return loadActor(db, { userId: id, surface: "ui", actorType: "user" });
};

describe("onboarding accountKind", () => {
  it("is null until answered, then round-trips and is audited with before and after", async () => {
    const o = await kit.makeOrg();
    await oneClient(o);
    expect((await run<Out>(o.owner, "onboarding.get", {})).accountKind).toBeNull();
    expect(await column(o.orgId)).toBeNull();
    const r = await run<Out>(o.owner, "onboarding.update", { accountKind: "own_business" });
    expect(r.accountKind).toBe("own_business");
    expect(await column(o.orgId)).toBe("own_business");
    expect((await run<Out>(o.owner, "onboarding.get", {})).accountKind).toBe("own_business");
    const rows = await kit.auditRows(o.orgId, "onboarding.update");
    expect(rows).toHaveLength(1);
    expect((rows[0]!.before as { accountKind: unknown }).accountKind).toBeNull();
    expect((rows[0]!.after as { accountKind: unknown }).accountKind).toBe("own_business");
  });

  it("another field leaves it alone, and a manager cannot set it", async () => {
    const o = await kit.makeOrg();
    await run(o.owner, "onboarding.update", { accountKind: "agency" });
    const r = await run<Out>(o.owner, "onboarding.update", { healthReportSeen: true });
    expect(r.accountKind).toBe("agency");
    expect(await codeOf(run(o.manager, "onboarding.update", { accountKind: "own_business" }))).toBe("FORBIDDEN");
    expect(await column(o.orgId)).toBe("agency");
  });

  it("OM4: an admin cannot change the kind, the owner can (the sign-up wizard is the owner's)", async () => {
    const o = await kit.makeOrg();
    await oneClient(o);
    const admin = await adminOf(o.orgId);
    expect(await codeOf(run(admin, "onboarding.update", { accountKind: "own_business" }))).toBe("FORBIDDEN");
    expect(await column(o.orgId)).toBeNull();
    expect((await run<Out>(o.owner, "onboarding.update", { accountKind: "own_business" })).accountKind).toBe("own_business");
    // an admin may still do what it always could: dismiss the checklist, and re-send the stored answer (no change)
    await run(admin, "onboarding.update", { dismissed: true });
    expect((await run<Out>(admin, "onboarding.update", { accountKind: "own_business" })).accountKind).toBe("own_business");
    expect(await codeOf(run(admin, "onboarding.update", { accountKind: "agency" }))).toBe("FORBIDDEN");
  });

  it("OM4: own_business is refused with more than one client, agency is not, and it works again at one", async () => {
    const o = await kit.makeOrg(); // two clients
    expect(await codeOf(run(o.owner, "onboarding.update", { accountKind: "own_business" }))).toBe("CONFLICT");
    expect(await column(o.orgId)).toBeNull();
    expect((await run<Out>(o.owner, "onboarding.update", { accountKind: "agency" })).accountKind).toBe("agency");
    await oneClient(o);
    expect((await run<Out>(o.owner, "onboarding.update", { accountKind: "own_business" })).accountKind).toBe("own_business");
    // going back to agency is always allowed
    expect((await run<Out>(o.owner, "onboarding.update", { accountKind: "agency" })).accountKind).toBe("agency");
  });

  it("OM4: the sign-up answer works on a brand-new organization with no client yet (the /welcome flow is the owner's)", async () => {
    const o = await kit.makeOrg();
    await db.delete(memberships).where(and(eq(memberships.orgId, o.orgId), isNotNull(memberships.workspaceId)));
    await db.delete(workspaces).where(eq(workspaces.orgId, o.orgId));
    expect((await run<Out>(o.owner, "onboarding.update", { accountKind: "own_business" })).accountKind).toBe("own_business");
  });

  it("rejects an unknown kind", async () => {
    const o = await kit.makeOrg();
    await expect(run(o.owner, "onboarding.update", { accountKind: "enterprise" })).rejects.toBeTruthy();
  });
});
