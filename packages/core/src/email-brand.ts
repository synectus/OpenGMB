import { eq, inArray } from "drizzle-orm";
import { memberships, type Db, type Tx } from "@opengmb/db";
import { loadBranding } from "./branding";
import { isClientRole } from "./client-role";
import type { EmailBrand, EmailMessage } from "./email";
import { loadReportLogo } from "./reports/logo";

/** Content id of the inline agency logo (the monthly report has always used this one). */
export const LOGO_CID = "agency-logo";

export type AgencyEmailBrand = { brand: EmailBrand; attachments?: NonNullable<EmailMessage["attachments"]> };

/**
 * What an agency email needs: the brand and, when the organization uploaded a logo, the prepared PNG as an inline attachment.
 * The uploaded file wins over the saved https link (the order `hostBranding` uses). A logo that cannot be read never fails a send:
 * the saved link, or the agency name, is used instead.
 */
export async function loadEmailBrand(db: Db | Tx, orgId: string): Promise<AgencyEmailBrand> {
  const b = await loadBranding(db, orgId);
  const brand: EmailBrand = { agencyName: b.agencyName, logoUrl: b.logoUrl, primaryColor: b.primaryColor };
  const logo = await loadReportLogo(db, orgId); // prepareReportLogo returns null for unreadable bytes; a failed SELECT must surface
  if (!logo) return { brand };
  return {
    brand: { ...brand, logoUrl: `cid:${LOGO_CID}`, logoSize: { width: logo.width, height: logo.height } },
    attachments: [
      { filename: "logo.png", content: Buffer.from(logo.png).toString("base64"), contentType: "image/png", contentId: LOGO_CID },
    ],
  };
}

/**
 * The organization whose branding mail to this user carries: the first membership, but only when the user has at least one
 * and every membership is a client role (the rule magic-link sign-in uses). Staff, mixed and not-yet-a-member users get null,
 * and then the platform brand.
 */
export async function clientOrgOfUser(db: Db | Tx, userId: string): Promise<string | null> {
  const ms = await db.select({ orgId: memberships.orgId, role: memberships.role }).from(memberships).where(eq(memberships.userId, userId));
  return ms.length > 0 && ms.every((m) => isClientRole(m.role)) ? ms[0]!.orgId : null;
}

/**
 * Of the users who hold a membership in any of `orgIds`, the `orgId/userId` pairs whose every membership in THAT organization is a
 * client role. One query for a whole run (the daily digest brands per organization and user).
 */
export async function clientMembersOfOrgs(db: Db | Tx, orgIds: string[]): Promise<Set<string>> {
  if (orgIds.length === 0) return new Set();
  const rows = await db
    .select({ orgId: memberships.orgId, userId: memberships.userId, role: memberships.role })
    .from(memberships)
    .where(inArray(memberships.orgId, orgIds));
  const all = new Set<string>();
  const staff = new Set<string>();
  for (const r of rows) {
    const k = `${r.orgId}/${r.userId}`;
    all.add(k);
    if (!isClientRole(r.role)) staff.add(k);
  }
  return new Set([...all].filter((k) => !staff.has(k)));
}
