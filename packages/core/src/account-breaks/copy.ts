import { PLATFORM_EMAIL_BRAND, oneLine, renderBrandedEmail } from "../email";

/** FB1: the two break emails. English only, like every other customer email (no language is stored per person). */

type Cta = { label: string; url: string };
export type BreakEmail = {
  subject: string;
  heading: string;
  paragraphs: string[];
  /** Why the person gets this email: shown small under the card. */
  footer: string[];
  cta: Cta;
  html: string;
  text: string;
};

export { oneLine };

/** `13 Nov 2026, 06:15` (UTC). */
function formatUtc(d: Date): string {
  return d.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" });
}

const trimSlash = (u: string) => u.replace(/\/+$/, "");

function finish(subject: string, heading: string, paragraphs: string[], footer: string[], cta: Cta): BreakEmail {
  const { html, text } = renderBrandedEmail(PLATFORM_EMAIL_BRAND, { heading, paragraphs, cta, footer });
  return { subject, heading, paragraphs, footer, cta, html, text };
}

/** Kind `google_access_lost`. */
export function accessLostEmail(a: { orgName: string; googleEmail: string; when: Date; activeLocations: number; appUrl: string }): BreakEmail {
  const org = oneLine(a.orgName, 80);
  const google = oneLine(a.googleEmail, 120);
  return finish(
    `Google access was removed for ${google}`,
    "Google access was removed",
    [
      `This is an automatic message from OpenGMB about the account ${org}.`,
      `On ${formatUtc(a.when)} UTC, Google refused the stored sign-in for the Google account ${google}. Google gives this answer when access for OpenGMB was removed in that Google account, or when the account's password or security settings changed.`,
      `Since then, OpenGMB has stopped updating reviews, posts and stats for the locations connected through this Google account (${a.activeLocations} active). Nothing has been deleted.`,
      "To resume, sign in to OpenGMB and reconnect the same Google account in Settings, Google. If you removed access on purpose, you can ignore this email.",
      "We send this email once for this event. You will hear from us again only if access is removed again after you reconnect.",
    ],
    [`You get this email because you are an owner or admin of ${org} in OpenGMB.`],
    { label: "Reconnect Google", url: `${trimSlash(a.appUrl)}/settings/google` },
  );
}

/** Kind `google_location_not_found`. `googleEmail` is the location's connection email, null when the connection is gone. */
export function notFoundEmail(a: {
  orgName: string;
  locationName: string;
  locationId: string;
  googleEmail: string | null;
  since: Date;
  streak: number;
  appUrl: string;
}): BreakEmail {
  const org = oneLine(a.orgName, 80);
  const loc = oneLine(a.locationName, 80);
  const manager = a.googleEmail ? `the connected Google account (${oneLine(a.googleEmail, 120)})` : "the connected Google account";
  return finish(
    `Google returned "not found" for ${loc}`,
    'Google returned "not found" for a location',
    [
      `This is an automatic message from OpenGMB about the account ${org}.`,
      `Since ${formatUtc(a.since)} UTC, Google has returned "not found" when OpenGMB asked for the reviews of ${loc}, including on our last ${a.streak} checks in a row.`,
      `Please check in Google Business Profile that the profile still exists, is verified and is not suspended, and that ${manager} can still manage it.`,
      "Until Google finds the profile again, OpenGMB cannot update this location. Your other locations are not affected. When Google finds it again, updates restart on their own.",
      "We send this email once for this location. You will hear from us again only if it happens again after the location has worked.",
    ],
    [`You get this email because you are an owner or admin of ${org} in OpenGMB.`],
    { label: "Open the location", url: `${trimSlash(a.appUrl)}/locations/${a.locationId}` },
  );
}
