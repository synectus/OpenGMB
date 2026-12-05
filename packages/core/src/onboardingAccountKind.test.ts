import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, organizations } from "@opengmb/db";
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

describe("onboarding accountKind", () => {
  it("is null until answered, then round-trips and is audited with before and after", async () => {
    const o = await kit.makeOrg();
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

  it("rejects an unknown kind", async () => {
    const o = await kit.makeOrg();
    await expect(run(o.owner, "onboarding.update", { accountKind: "enterprise" })).rejects.toBeTruthy();
  });
});
