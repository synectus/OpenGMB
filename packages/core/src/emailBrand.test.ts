/** EM1 pass 2: an agency's client sees the agency (verification, password reset), and an uploaded agency logo rides along as an inline image. */
import { randomBytes } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, memberships, orgBranding, reviewReplies, reviews, storedFiles, users, type Db } from "@opengmb/db";
import { createAuth } from "./auth";
import { setEmailSender, type EmailMessage } from "./email";
import { clientOrgOfUser, loadEmailBrand } from "./email-brand";
import { MockGoogleClient } from "./google/mock-client";
import { makeKit } from "./testkit";
import { notifyApprovalRequested } from "./approvals";
import { sendVerificationLink } from "./verification-email";
import { sendPasswordResetEmail } from "./password-reset";
import { sweepReviewRequests } from "./review-requests/sweep";

const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql: client } = createDb(url);
const kit = makeKit(db, new MockGoogleClient());
const BASE = "https://app.example.test";
const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sent: EmailMessage[] = [];
const prevUrl = process.env.BETTER_AUTH_URL;

function solidPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 200)]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
}

beforeAll(() => {
  process.env.BETTER_AUTH_URL = BASE;
  setEmailSender(async (m) => void sent.push(m), true);
});
afterEach(() => {
  sent.length = 0;
});
afterAll(async () => {
  setEmailSender(null);
  if (prevUrl === undefined) delete process.env.BETTER_AUTH_URL;
  else process.env.BETTER_AUTH_URL = prevUrl;
  await kit.deactivateAll();
  await client.end();
});

const LINK = "https://cdn.example.test/agency.png";
/** An organization named "Brightline ...", with an https logo link, an agency colour and (optionally) an uploaded logo. */
async function agencyOrg(upload: boolean, bytes: Buffer = solidPng(240, 80)) {
  const org = await kit.makeOrg();
  const agencyName = `Brightline ${uniq()}`;
  await db.insert(orgBranding).values({ orgId: org.orgId, agencyName, logoUrl: LINK, primaryColor: "#ffe600" });
  if (upload) await db.insert(storedFiles).values({ orgId: org.orgId, workspaceId: null, kind: "logo", contentType: "image/png", byteSize: bytes.length, sha256: randomBytes(32).toString("hex"), bytes, createdBy: org.ownerId });
  const [approver] = await db.select().from(users).where(eq(users.id, org.approverA.userId));
  return { org, agencyName, approver: approver! };
}
const user = async (id: string) => {
  const [u] = await db.select().from(users).where(eq(users.id, id));
  return { id: u!.id, email: u!.email, name: "Pat" };
};
const only = () => {
  expect(sent).toHaveLength(1);
  return sent[0]!;
};
const showsUpload = (m: EmailMessage) => {
  expect(m.html).toContain('src="cid:agency-logo"');
  expect(m.html).toContain('width="120" height="40"');
  expect(m.attachments).toHaveLength(1);
  expect(m.attachments![0]).toMatchObject({ filename: "logo.png", contentType: "image/png", contentId: "agency-logo" });
  expect(Buffer.from(m.attachments![0]!.content, "base64").subarray(1, 4).toString()).toBe("PNG");
};
const showsLinkOnly = (m: EmailMessage) => {
  expect(m.html).toContain(`src="${LINK}"`);
  expect(m.html).not.toContain("cid:");
  expect(m.attachments ?? []).toHaveLength(0);
};

describe("loadEmailBrand", () => {
  it("an uploaded logo wins over the https link, with its pixel size", async () => {
    const a = await agencyOrg(true);
    const r = await loadEmailBrand(db, a.org.orgId);
    expect(r.brand).toMatchObject({ agencyName: a.agencyName, logoUrl: "cid:agency-logo", primaryColor: "#ffe600", logoSize: { width: 240, height: 80 } });
    expect(r.attachments).toHaveLength(1);
  });
  it("only a saved link: the link, no attachment", async () => {
    const a = await agencyOrg(false);
    const r = await loadEmailBrand(db, a.org.orgId);
    expect(r.brand.logoUrl).toBe(LINK);
    expect(r.brand.logoSize).toBeUndefined();
    expect(r.attachments).toBeUndefined();
  });
  it("a logo that cannot be read falls back to the link and never throws", async () => {
    const a = await agencyOrg(true, Buffer.from("this is not an image"));
    const r = await loadEmailBrand(db, a.org.orgId);
    expect(r.brand.logoUrl).toBe(LINK);
    expect(r.attachments).toBeUndefined();
  });
});

describe("clientOrgOfUser", () => {
  it("client-only gives the organization; staff, mixed and no membership give null", async () => {
    const a = await agencyOrg(false);
    expect(await clientOrgOfUser(db, a.approver.id)).toBe(a.org.orgId);
    expect(await clientOrgOfUser(db, a.org.ownerId)).toBeNull();
    const other = await agencyOrg(false);
    await db.insert(memberships).values({ orgId: other.org.orgId, userId: a.approver.id, role: "owner" });
    expect(await clientOrgOfUser(db, a.approver.id)).toBeNull(); // client in one organization, staff in another
    const lonely = `u-${uniq()}`;
    await db.insert(users).values({ id: lonely, name: "N", email: `${lonely}@example.test` });
    expect(await clientOrgOfUser(db, lonely)).toBeNull();
  });
});

describe("verification and password reset: whose look", () => {
  it("staff get OpenGMB: subject, wording, footer and look", async () => {
    const a = await agencyOrg(false);
    const u = await user(a.org.ownerId);
    await sendVerificationLink(db, u, `${BASE}/api/auth/verify-email?token=t`);
    const v = only();
    expect(v.subject).toBe("Confirm your OpenGMB email address");
    expect(v.text).toContain("Hi Pat, confirm this address to finish creating your OpenGMB account.");
    expect(v.text).toContain("You get this email because this address was used to sign up for OpenGMB.");
    expect(v.html).toContain("by Synectus");
    sent.length = 0;
    sendPasswordResetEmail(db, u, "tok", BASE);
    for (let i = 0; i < 100 && sent.length === 0; i++) await sleep(50);
    expect(only().subject).toBe("Reset your OpenGMB password");
    expect(only().html).toContain("by Synectus");
  });
  it("a user with no membership yet gets OpenGMB", async () => {
    const id = `u-${uniq()}`;
    await db.insert(users).values({ id, name: "N", email: `${id}@example.test` });
    await sendVerificationLink(db, { id, email: `${id}@example.test`, name: "Pat" }, `${BASE}/api/auth/verify-email?token=t`);
    expect(only().subject).toBe("Confirm your OpenGMB email address");
    expect(only().html).toContain("by Synectus");
  });
  it("an agency's client gets the agency: brand, subject, wording and footer", async () => {
    const a = await agencyOrg(false);
    const u = await user(a.approver.id);
    await sendVerificationLink(db, u, `${BASE}/api/auth/verify-email?token=t`);
    const v = only();
    expect(v.subject).toBe(`Confirm your email address for ${a.agencyName}`);
    expect(v.text).toContain(`Hi Pat, confirm this address to finish creating your account with ${a.agencyName}.`);
    expect(v.text).toContain("If you did not sign up, you can ignore this email.");
    expect(v.text).toContain(`You get this email because this address was used to sign up with ${a.agencyName}.`);
    expect(v.html).not.toMatch(/by Synectus|#f96535|#c2410c/);
    expect(v.html).toContain('bgcolor="#ffe600"');
    showsLinkOnly(v);
    sent.length = 0;
    sendPasswordResetEmail(db, u, "tok", BASE);
    for (let i = 0; i < 100 && sent.length === 0; i++) await sleep(50);
    const r = only();
    expect(r.subject).toBe(`Reset your password for ${a.agencyName}`);
    expect(r.text).toContain("If you did not ask for this, you can ignore this email. Your password stays as it is.");
    expect(r.text).toContain("You get this email because someone asked to reset the password for this address.");
    expect(r.html).not.toMatch(/by Synectus|#f96535|#c2410c/);
  });
  it("an agency's client with an uploaded logo gets the inline image on both", async () => {
    const a = await agencyOrg(true);
    const u = await user(a.approver.id);
    await sendVerificationLink(db, u, `${BASE}/api/auth/verify-email?token=t`);
    showsUpload(only());
    sent.length = 0;
    sendPasswordResetEmail(db, u, "tok", BASE);
    for (let i = 0; i < 100 && sent.length === 0; i++) await sleep(50);
    showsUpload(only());
  });
});

describe("uploaded agency logo in invitation, magic link, approval and review request", () => {
  const invite = async (upload: boolean) => {
    const a = await agencyOrg(upload);
    const email = `invitee-${uniq()}@example.test`;
    await kit.run(a.org.owner, "invitations.create", { email, role: "client_approver", workspaceId: a.org.a });
    return sent.find((m) => m.to === email)!;
  };
  it("invitation", async () => {
    showsUpload(await invite(true));
    sent.length = 0;
    showsLinkOnly(await invite(false));
  });

  const magic = async (upload: boolean) => {
    const a = await agencyOrg(upload);
    const auth = createAuth(db, { secret: randomBytes(32).toString("hex"), baseURL: BASE });
    const res = await auth.handler(new Request(`${BASE}/api/auth/sign-in/magic-link`, { method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify({ email: a.approver.email, callbackURL: "/" }) }));
    expect(res.ok).toBe(true);
    for (let i = 0; i < 100 && !sent.some((m) => m.to === a.approver.email); i++) await sleep(50);
    return sent.find((m) => m.to === a.approver.email)!;
  };
  it("magic link", async () => {
    showsUpload(await magic(true));
    sent.length = 0;
    showsLinkOnly(await magic(false));
  });

  const approval = async (upload: boolean) => {
    const a = await agencyOrg(upload);
    const loc = await a.org.mkLoc(a.org.a, { name: "Loc" });
    const [rv] = await db.insert(reviews).values({ orgId: a.org.orgId, workspaceId: a.org.a, locationId: loc.row.id, googleReviewName: `${loc.parent}/reviews/${uniq()}`, reviewerDisplayName: "C", starRating: 2, comment: "ok", createTime: new Date(), updateTime: new Date() }).returning();
    const [rp] = await db.insert(reviewReplies).values({ orgId: a.org.orgId, workspaceId: a.org.a, reviewId: rv!.id, revision: 1, body: "Thanks", status: "pending_approval", createdBy: a.org.ownerId, createdSurface: "ui", submittedAt: new Date() }).returning();
    await db.transaction((tx) => notifyApprovalRequested(tx, async () => {}, { orgId: a.org.orgId, workspaceId: a.org.a, type: "reply", id: rp!.id, submittedAt: new Date() }));
    return sent.find((m) => m.to === a.approver.email)!;
  };
  it("approval", async () => {
    showsUpload(await approval(true));
    sent.length = 0;
    showsLinkOnly(await approval(false));
  });

  const reviewRequest = async (upload: boolean) => {
    const a = await agencyOrg(upload);
    const loc = await a.org.mkLoc(a.org.a, { name: "Loc", title: "Acme Dental" });
    await kit.run(a.org.owner, "reviewLinks.save", { locationId: loc.row.id, placeId: "ChIJ-test-place-id_1" });
    await kit.run(a.org.owner, "workspaces.setSenderIdentity", { workspaceId: a.org.a, legalName: "Acme Dental Pty Ltd", postalAddress: "12 George St, Sydney NSW 2000, Australia" });
    const { campaignId } = await kit.run<{ campaignId: string }>(a.org.owner, "reviewRequests.create", { locationId: loc.row.id, name: "Visits", reminderDays: 3 });
    const email = `customer-${uniq()}@example.test`;
    await kit.run(a.org.owner, "reviewRequests.addRecipients", { campaignId, recipients: [{ email, name: "Sam" }, { email: `second-${uniq()}@example.test`, name: "Alex" }], listSource: "purchase", confirmPermission: true });
    await kit.run(a.org.owner, "reviewRequests.start", { campaignId });
    await sweepReviewRequests(db as Db, { now: new Date(Date.UTC(2033, 0, 10, 10)), base: BASE, orgIds: [a.org.orgId], dailyLimit: 1000, send: async (m) => void sent.push(m) });
    return sent.filter((m) => m.to.endsWith("@example.test"));
  };
  it("review request: every message of the batch carries the logo", async () => {
    const msgs = await reviewRequest(true);
    expect(msgs).toHaveLength(2);
    for (const m of msgs) showsUpload(m);
    sent.length = 0;
    const plain = await reviewRequest(false);
    expect(plain).toHaveLength(2);
    for (const m of plain) showsLinkOnly(m);
  });
});

describe("subjects with an agency name are one line", () => {
  it("verification, reset and invitation collapse line breaks and control characters", async () => {
    const a = await agencyOrg(false);
    await db.update(orgBranding).set({ agencyName: "Bright\r\nline\u0007 Media" }).where(eq(orgBranding.orgId, a.org.orgId));
    const u = await user(a.approver.id);
    await sendVerificationLink(db, u, `${BASE}/api/auth/verify-email?token=t`);
    expect(only().subject).toBe("Confirm your email address for Bright line Media");
    sent.length = 0;
    sendPasswordResetEmail(db, u, "tok", BASE);
    for (let i = 0; i < 100 && sent.length === 0; i++) await sleep(50);
    expect(only().subject).toBe("Reset your password for Bright line Media");
    sent.length = 0;
    const email = `inv-${uniq()}@example.test`;
    await kit.run(a.org.owner, "invitations.create", { email, role: "client_approver", workspaceId: a.org.a });
    expect(sent.find((m) => m.to === email)!.subject).toBe("Bright line Media invited you to OpenGMB");
  });
});

describe("a 100 character agency name stays whole in subjects", () => {
  it("verification and reset", async () => {
    const a = await agencyOrg(false);
    const name = `Brightline ${"x".repeat(89)}`;
    expect(name).toHaveLength(100);
    await db.update(orgBranding).set({ agencyName: name }).where(eq(orgBranding.orgId, a.org.orgId));
    const u = await user(a.approver.id);
    await sendVerificationLink(db, u, `${BASE}/api/auth/verify-email?token=t`);
    expect(only().subject).toBe(`Confirm your email address for ${name}`);
    sent.length = 0;
    sendPasswordResetEmail(db, u, "tok", BASE);
    for (let i = 0; i < 100 && sent.length === 0; i++) await sleep(50);
    expect(only().subject).toBe(`Reset your password for ${name}`);
  });
});
