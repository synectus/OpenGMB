import { createHash } from "node:crypto";
import type { Db, Tx } from "@opengmb/db";
import { emailFromForUser, originForUser } from "./custom-domains";
import { clientOrgOfUser, loadEmailBrand } from "./email-brand";
import { PLATFORM_EMAIL_BRAND, oneLine, emailConfigured, getEmailSender, renderBrandedEmail } from "./email";

/**
 * The sign-up verification mail, sent through the same SendEmail abstraction as every other mail
 * (Resend once RESEND_API_KEY and EMAIL_FROM are set, the mock before). Until a provider is set up
 * nothing leaves the system, so the link is logged for the operator to open; the log line is the
 * only place the link appears.
 */
export async function sendVerificationLink(
  db: Db | Tx,
  user: { id: string; email: string; name: string },
  rawUrl: string,
) {
  // A client of an agency with its own address confirms on that address: only the origin changes, the token path does not.
  const given = new URL(rawUrl);
  const origin = await originForUser(db, user.id, given.origin);
  const url =
    origin === given.origin ? rawUrl : `${origin}${given.pathname}${given.search}${given.hash}`;
  if (!emailConfigured()) {
    console.log(`[email:mock] verification link for ${user.email}: ${url}`);
  }
  // Someone who only belongs to an agency as its client sees the agency, not OpenGMB.
  const orgId = await clientOrgOfUser(db, user.id);
  const agency = orgId ? await loadEmailBrand(db, orgId) : null;
  const name = agency?.brand.agencyName;
  const { html, text } = renderBrandedEmail(agency?.brand ?? PLATFORM_EMAIL_BRAND, {
    heading: "Confirm your email address",
    paragraphs: [
      name
        ? `Hi ${user.name}, confirm this address to finish creating your account with ${name}.`
        : `Hi ${user.name}, confirm this address to finish creating your OpenGMB account.`,
      "If you did not sign up, you can ignore this email.",
    ],
    cta: { label: "Confirm email", url },
    footer: [name ? `You get this email because this address was used to sign up with ${name}.` : "You get this email because this address was used to sign up for OpenGMB."],
  });
  await getEmailSender()({
    from: await emailFromForUser(db, user.id),
    to: user.email,
    subject: name ? `Confirm your email address for ${oneLine(name, 100)}` : "Confirm your OpenGMB email address",
    html,
    text,
    ...(agency?.attachments ? { attachments: agency.attachments } : {}),
    idempotencyKey: `verify-email-${createHash("sha256").update(url).digest("hex").slice(0, 32)}`,
  });
}
