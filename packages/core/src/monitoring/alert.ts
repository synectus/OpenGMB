import { randomUUID } from "node:crypto";
import { alertEmail } from "../config/monitoring";
import { PLATFORM_EMAIL_BRAND, emailConfigured, emailFrom, getEmailSender, renderBrandedEmail } from "../email";
import { sanitizeMessage } from "./sanitize";

export type AlertDelivery = "email" | "log";

/** Where an alert would go right now: an email only when ALERT_EMAIL and an email provider are both set. */
export function alertDelivery(): AlertDelivery {
  return alertEmail() && emailConfigured() ? "email" : "log";
}

/**
 * Sends one alert. Without ALERT_EMAIL or an email provider (dev, tests) it is written to the log as
 * `[alert] ...` instead. Never throws: a broken mailer must not take the thing being monitored down.
 */
export async function sendAlert(subject: string, text: string): Promise<AlertDelivery> {
  const to = alertEmail();
  const line = `[alert] ${subject} :: ${text.replace(/\s+/g, " ")}`;
  if (!to || !emailConfigured()) {
    console.log(line);
    return "log";
  }
  try {
    const mail = renderBrandedEmail(PLATFORM_EMAIL_BRAND, {
      heading: subject,
      paragraphs: [],
      blocks: [{ pre: text }],
      footer: ["You get this email because this address is the alert address of this OpenGMB installation."],
    });
    await getEmailSender()({
      from: emailFrom(),
      to,
      subject: `[SynGMB] ${subject}`,
      text: mail.text,
      html: mail.html,
      idempotencyKey: randomUUID(),
    });
    return "email";
  } catch (e) {
    console.error(`[alert] email failed (${e instanceof Error ? sanitizeMessage(e.message) : "unknown"}); ${line}`);
    return "log";
  }
}
