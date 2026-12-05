import { and, eq, isNull } from "drizzle-orm";
import { memberships, organizations, users, type Db, type Tx } from "@opengmb/db";
import { PLATFORM_EMAIL_BRAND, emailFrom, getEmailSender, oneLine, renderBrandedEmail, type SendEmail } from "../email";

/**
 * FX13b: the email the previous account's owners get when a location is moved away from it because another OpenGMB account's
 * Google account manages it. English only, like every other customer email. It names the location (that account's own data) and
 * nothing of the importer: no account name, no member, no address.
 */
export function locationMovedEmail(a: { orgName: string; locationName: string }) {
  const org = oneLine(a.orgName, 80);
  const place = oneLine(a.locationName, 120);
  const heading = `${place} was moved to another OpenGMB account`;
  const paragraphs = [
    `${place} was set up in your OpenGMB account ${org}. It has now been moved to another OpenGMB account, because the Google account connected to that account manages this location on Google.`,
    "Nothing changed on Google: the business profile, its reviews and its posts on Google are exactly as they were.",
    `In ${org}, ${place} is now inactive. Its history stays in your account. Posts scheduled for it and replies waiting to be sent will not go out.`,
    "If you did not expect this, contact OpenGMB support and tell us the business name.",
  ];
  const footer = [`You get this email because you are an owner of ${org} in OpenGMB. We send it once for this move.`];
  const { html, text } = renderBrandedEmail(PLATFORM_EMAIL_BRAND, { heading, paragraphs, footer });
  return { subject: oneLine(heading, 200), html, text };
}

export type LocationMove = { orgId: string; locationId: string; locationName: string; importId: string };

/** The queue the move enqueues (inside its own transaction) and the worker drains. */
export const LOCATION_MOVED_EMAIL_QUEUE = "locations.moved_email";

/**
 * Worker side: email the owners (org-wide role) of the account that lost the location. The job exists iff the move committed
 * (it is enqueued in the move's transaction), so a crash after commit loses nothing and a rolled-back move sends nothing. One
 * message per owner per move (the idempotency key names the old location, the import and the owner), so a retry never doubles
 * an email. Throws when any owner could not be emailed, so pg-boss retries; the import itself never depends on it.
 */
export async function processLocationMovedEmail(db: Db | Tx, m: LocationMove, send: SendEmail = getEmailSender()): Promise<{ sent: number }> {
  const owners = await db
    .select({ userId: users.id, email: users.email })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.orgId, m.orgId), eq(memberships.role, "owner"), isNull(memberships.workspaceId)));
  if (owners.length === 0) return { sent: 0 };
  const [org] = await db.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, m.orgId));
  const mail = locationMovedEmail({ orgName: org?.name ?? "your account", locationName: m.locationName });
  let sent = 0;
  let failed = 0;
  for (const o of owners) {
    try {
      await send({
        from: emailFrom(),
        to: o.email,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        idempotencyKey: `location-moved:${m.locationId}:${m.importId}:${o.userId}`,
      });
      sent++;
    } catch {
      failed++;
    }
  }
  if (failed > 0) throw new Error(`moved-location email failed for ${failed} of ${owners.length} owners of location ${m.locationId}`);
  return { sent };
}
