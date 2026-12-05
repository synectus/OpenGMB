import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, locations, organizations, workspaceReplySettings } from "@opengmb/db";
import { decideApproval, getWorkspaceReplySettings } from "./reviews/workspace-settings";
import { processProfileSnapshot } from "./profile/watch";
import { ThrottledGoogleClient } from "./google/throttled-client";
import { isHealthcareCategory } from "./config/healthcare-categories";
import { MockGoogleClient } from "./google/mock-client";
import { codeOf, makeKit } from "./testkit";

// OM3: automatic replies cannot be turned on for a healthcare business (by its Google category), and the CHECK on account_kind.
const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql: pg } = createDb(url);
const mock = new MockGoogleClient();
const kit = makeKit(db, mock);
const { run } = kit;
afterAll(async () => {
  await kit.deactivateAll();
  await pg.end();
});

describe("isHealthcareCategory", () => {
  it.each(["categories/gcid:dentist", "gcid:chiropractor", "categories/gcid:physiotherapist", "categories/gcid:pain_management_physician", "categories/gcid:medical_clinic", "categories/gcid:pharmacy", "categories/gcid:hospital"])("%s is healthcare", (id) =>
    expect(isHealthcareCategory(id)).toBe(true));
  it.each(["categories/gcid:chiropractor", "gcid:osteopath", "categories/gcid:acupuncturist", "gcid:podiatrist", "gcid:optometrist", "gcid:psychologist", "gcid:nursing_home", "gcid:hospice", "gcid:midwife", "gcid:urgent_care_center", "gcid:cardiologist", "gcid:gynecologist", "gcid:otolaryngologist", "gcid:physiotherapy_center", "gcid:physical_rehabilitation_center", "gcid:obstetrics_gynecology_clinic", "gcid:neurosurgeon", "gcid:general_hospital", "gcid:addiction_treatment_center", "gcid:speech_pathologist", "gcid:dialysis_center", "gcid:sleep_clinic", "gcid:cancer_treatment_center", "gcid:dietitian", "gcid:general_practitioner", "gcid:audiologist"])("%s is healthcare (list)", (id) =>
    expect(isHealthcareCategory(id)).toBe(true));
  it.each(["categories/gcid:plant_nursery", "gcid:tree_surgeon", "gcid:animal_hospital", "gcid:veterinarian", "gcid:health_food_store", "gcid:nursery_school", "gcid:surgical_supply_store", "gcid:medical_spa", "gcid:retirement_home", "gcid:massage_therapist", "gcid:medical_billing_service", "gcid:dental_supply_store", "gcid:hearing_aid_store"])("%s is NOT healthcare (vets are not HIPAA)", (id) =>
    expect(isHealthcareCategory(id)).toBe(false));
  it.each(["categories/gcid:plumber", "categories/gcid:restaurant", null, undefined, ""])("%s is not", (id) => expect(isHealthcareCategory(id)).toBe(false));
});

describe("workspaceSettings.update on a healthcare business", () => {
  it("refuses automatic replies (FORBIDDEN) without setting the HIPAA flag; a plumber is fine", async () => {
    const o = await kit.makeOrg();
    await o.mkLoc(o.a, { primaryCategory: "categories/gcid:dentist" });
    await o.mkLoc(o.b, { primaryCategory: "categories/gcid:plumber" });
    expect(await codeOf(run(o.owner, "workspaceSettings.update", { workspaceId: o.a, autoApproveMinStars: 5 }))).toBe("FORBIDDEN");
    const s = await run<{ autoApproveLocked: boolean; autoApproveMinStars: number | null }>(o.owner, "workspaceSettings.get", { workspaceId: o.a });
    expect(s.autoApproveLocked).toBe(true);
    expect(s.autoApproveMinStars).toBeNull();
    // turning it off stays possible, and the other client is unaffected
    await run(o.owner, "workspaceSettings.update", { workspaceId: o.a, autoApproveMinStars: null });
    const r = await run<{ autoApproveMinStars: number | null }>(o.owner, "workspaceSettings.update", { workspaceId: o.b, autoApproveMinStars: 5 });
    expect(r.autoApproveMinStars).toBe(5);
  });
});

describe("autoApproveMinStars from the first-run step", () => {
  it("5 and 4 record who and when; null clears them", async () => {
    const o = await kit.makeOrg();
    const row = async () => (await db.select().from(workspaceReplySettings).where(eq(workspaceReplySettings.workspaceId, o.a)))[0]!;
    await run(o.owner, "workspaceSettings.update", { workspaceId: o.a, autoApproveMinStars: 5 });
    expect(await row()).toMatchObject({ autoApproveMinStars: 5, autoApproveEnabledBy: o.ownerId });
    expect((await row()).autoApproveEnabledAt).toBeInstanceOf(Date);
    await run(o.owner, "workspaceSettings.update", { workspaceId: o.a, autoApproveMinStars: 4 });
    expect(await row()).toMatchObject({ autoApproveMinStars: 4 });
    await run(o.owner, "workspaceSettings.update", { workspaceId: o.a, autoApproveMinStars: null });
    expect(await row()).toMatchObject({ autoApproveMinStars: null, autoApproveEnabledBy: null, autoApproveEnabledAt: null });
  });
});

describe("organizations.account_kind CHECK", () => {
  it("rejects a value that is not own_business or agency, accepts null", async () => {
    const o = await kit.makeOrg();
    await expect(pg`update organizations set account_kind = 'enterprise' where id = ${o.orgId}`).rejects.toThrow(/organizations_account_kind_check/);
    await pg`update organizations set account_kind = 'agency' where id = ${o.orgId}`;
    await pg`update organizations set account_kind = null where id = ${o.orgId}`;
    expect((await db.select({ k: organizations.accountKind }).from(organizations).where(eq(organizations.id, o.orgId)))[0]!.k).toBeNull();
  });
});

describe("the ONE settings read (getWorkspaceReplySettings)", () => {
  it("a 5-star rule stops applying when a dentist location is added: not auto-approved, get shows locked with no rule", async () => {
    const o = await kit.makeOrg();
    await o.mkLoc(o.a, { primaryCategory: "categories/gcid:plumber" });
    await run(o.owner, "workspaceSettings.update", { workspaceId: o.a, autoApproveMinStars: 5 });
    const eff = () => db.transaction((tx) => getWorkspaceReplySettings(tx, o.a));
    expect(decideApproval(await eff(), 5).autoApprove).toBe(true);
    await o.mkLoc(o.a, { primaryCategory: "categories/gcid:dentist" });
    const s = await eff();
    expect(s.autoApproveMinStars).toBeNull();
    expect(decideApproval(s, 5)).toEqual({ autoApprove: false, autoPublish: false });
    const g = await run<{ autoApproveLocked: boolean; autoApproveMinStars: number | null; autoPublish: boolean }>(o.owner, "workspaceSettings.get", { workspaceId: o.a });
    expect(g).toMatchObject({ autoApproveLocked: true, autoApproveMinStars: null, autoPublish: false });
  });
});

describe("the category is kept fresh", () => {
  it("the nightly profile snapshot fills it for a row that has none and updates it when Google changes it", async () => {
    const o = await kit.makeOrg();
    const loc = await o.mkLoc(o.a); // inserted without a category (a row imported before OM3)
    const row = async () => (await db.select({ c: locations.primaryCategory }).from(locations).where(eq(locations.id, loc.row.id)))[0]!.c;
    expect(await row()).toBeNull();
    const client = new ThrottledGoogleClient(mock, db);
    await processProfileSnapshot(db, { locationId: loc.row.id }, { client });
    expect(await row()).toBe("categories/gcid:dentist");
    mock.editLocation(loc.google, { categories: { primaryCategory: { name: "categories/gcid:plumber" } } }, ["categories"]);
    await processProfileSnapshot(db, { locationId: loc.row.id }, { client });
    expect(await row()).toBe("categories/gcid:plumber");
  });
});

describe("Home's auto-approve chip", () => {
  it("lists a workspace with a rule, and drops it once a healthcare location makes it locked", async () => {
    const o = await kit.makeOrg();
    await o.mkLoc(o.a, { primaryCategory: "categories/gcid:plumber" });
    await run(o.owner, "workspaceSettings.update", { workspaceId: o.a, autoApproveMinStars: 5 });
    const rules = async () => (await run<{ autoApprove: { workspaceName: string; minStars: number }[] }>(o.owner, "attention.queue", {})).autoApprove;
    expect(await rules()).toHaveLength(1);
    await o.mkLoc(o.a, { primaryCategory: "categories/gcid:dentist" });
    expect(await rules()).toEqual([]);
  });

  it("a mixed set in one call: the locked workspace is left out, the other stays", async () => {
    const o = await kit.makeOrg();
    await o.mkLoc(o.a, { primaryCategory: "categories/gcid:plumber" });
    await o.mkLoc(o.b, { primaryCategory: "categories/gcid:plumber" });
    await run(o.owner, "workspaceSettings.update", { workspaceId: o.a, autoApproveMinStars: 5 });
    await run(o.owner, "workspaceSettings.update", { workspaceId: o.b, autoApproveMinStars: 4 });
    await o.mkLoc(o.a, { primaryCategory: "categories/gcid:dentist" });
    const r = (await run<{ autoApprove: { workspaceName: string; minStars: number }[] }>(o.owner, "attention.queue", {})).autoApprove;
    expect(r).toEqual([{ workspaceName: "B", minStars: 4 }]);
  });
});
