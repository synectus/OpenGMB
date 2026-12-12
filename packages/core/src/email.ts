import { getIntegration } from "./integrations";
import { reportLimitEvent } from "./limits/alerts";
import { reportProviderFailure } from "./monitoring/provider-failures";

export type EmailMessage = {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  idempotencyKey: string;
  /** Extra mail headers, e.g. List-Unsubscribe. Resend accepts a `headers` object. */
  headers?: Record<string, string>;
  /** Where a reply goes (Resend `reply_to`). */
  replyTo?: string;
  /** Inline images, referenced in the html as `cid:<contentId>`. `content` is base64. */
  attachments?: { filename: string; content: string; contentType: string; contentId: string }[];
};
export type SendEmail = (msg: EmailMessage) => Promise<void>;

/** Resend REST API: https://resend.com/docs/api-reference/emails/send-email */
export function resendSendEmail(apiKey: string): SendEmail {
  return async (msg) => {
    const { idempotencyKey, attachments, replyTo, ...rest } = msg;
    const body = {
      ...rest,
      ...(replyTo ? { reply_to: replyTo } : {}),
      ...(attachments
        ? {
            attachments: attachments.map((a) => ({
              filename: a.filename,
              content: a.content,
              content_type: a.contentType,
              content_id: a.contentId,
            })),
          }
        : {}),
    };
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "idempotency-key": idempotencyKey,
      },
      body: JSON.stringify(body),
    }).catch((e: unknown) => {
      reportLimitEvent("email_failed");
      reportProviderFailure({ provider: "resend", operation: "send", status: 0, payer: "platform" });
      throw e;
    });
    if (!res.ok) {
      reportLimitEvent("email_failed");
      reportProviderFailure({ provider: "resend", operation: "send", status: res.status, payer: "platform" });
      throw new Error(`Resend responded ${res.status}`);
    }
  };
}

/** Dev/CI sender when no provider is configured: records that a mail would go out, never its body. */
export const mockSendEmail: SendEmail = async (msg) => {
  console.log(`[email:mock] to=${msg.to} subject=${JSON.stringify(msg.subject)}`);
};

let override: { send: SendEmail; configured: boolean } | null = null;

/** Tests inject a fake sender (and whether it counts as a configured provider). null restores env. */
export function setEmailSender(send: SendEmail | null, configured = true): void {
  override = send ? { send, configured } : null;
}

/** True when mail really leaves the system: both RESEND_API_KEY and EMAIL_FROM are set (environment or in-app). */
export function emailConfigured(): boolean {
  if (override) return override.configured;
  return Boolean(getIntegration("RESEND_API_KEY") && getIntegration("EMAIL_FROM"));
}

export function emailFrom(): string {
  return getIntegration("EMAIL_FROM") || "OpenGMB <noreply@localhost.invalid>";
}

/** The sender actions use: the injected fake, Resend when configured, otherwise the mock. */
export function getEmailSender(): SendEmail {
  if (override) return override.send;
  const key = getIntegration("RESEND_API_KEY");
  return emailConfigured() && key ? resendSendEmail(key) : mockSendEmail;
}

/**
 * One line: whitespace, control characters (C0 and C1), zero-width space and bidi overrides squeezed to a space, then cut to `max`
 * characters (code points, so an emoji is never split). Customer-written names never carry a line break into a subject or text.
 * An agency name can be 100 characters, so subjects pass 100 for it.
 */
export function oneLine(s: string, max = 80): string {
  return Array.from(s.replace(/[\s\p{Cc}\u200b\u202a-\u202e\u2066-\u2069]+/gu, " ").trim()).slice(0, max).join("");
}

export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** What emails need from an organization's branding (already validated on write). */
export type EmailBrand = {
  agencyName: string;
  logoUrl: string | null;
  primaryColor: string | null;
  /** Pixel size of the logo when known (an uploaded logo), so the image gets real width and height attributes. */
  logoSize?: { width: number; height: number };
  /** True only for OpenGMB's own mail. Anything without it is agency mail and never shows the OpenGMB look. */
  platform?: true;
};

/** OpenGMB's own mail (sign-up, password reset, platform admin and monitoring mail). */
export const PLATFORM_EMAIL_BRAND: EmailBrand = { agencyName: "OpenGMB", logoUrl: null, primaryColor: null, platform: true };

/** Where OpenGMB's own mail differs from neutral agency mail. Change the platform look here and nowhere else. */
const PLATFORM_LOOK = {
  markBg: "#f96535",
  markInk: "#1a1a1a",
  tagline: "by Synectus",
  button: "#c2410c",
  link: "#c2410c",
  dark: { button: "#f96535", buttonText: "#1a1a1a", link: "#ff8a5c" },
} as const;

const NEUTRAL = { button: "#1a1a1a", link: "#1a1a1a" } as const;
/** Light values are the same for both kinds of mail; dark values come from apps/web/lib/theme/tokens.ts (DARK). */
const LIGHT = { ground: "#f6f6f7", card: "#ffffff", border: "#e6e4e1", text: "#1a1a1a", muted: "#5c5f66" } as const;
const DARK = { ground: "#0e1420", card: "#151d2c", border: "#243047", text: "#f1f2f4", muted: "#a7afbf" } as const;

const FONT_HEAD = "'Plus Jakarta Sans',Inter,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const FONT_BODY = "Inter,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
/** Long tokens, URLs and names break instead of widening the message. */
const WRAP = "overflow-wrap:anywhere;word-break:break-word";

const HEX = /^#[0-9a-f]{6}$/i;

function luminance(hex: string): number {
  const ch = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};
/** Whichever of dark and white text reads better on `bg` (WCAG contrast ratio). */
const textOn = (bg: string) => (contrast(bg, "#1a1a1a") >= contrast(bg, "#ffffff") ? "#1a1a1a" : "#ffffff");

const BARE_URL = /https?:\/\/[^\s<>"\u201c\u201d\u2018\u2019]+/g;

function isHttpUrl(u: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(u).protocol);
  } catch {
    return false;
  }
}

function originOf(u: string): string | null {
  try {
    return new URL(u).origin;
  } catch {
    return null;
  }
}

/**
 * Escaped text in which bare URLs of this app (same origin as the base URL) become links; any other URL, or no base URL, stays plain
 * text, because customer-written text can hold any URL. Every piece is escaped on its own; the link text is the URL.
 */
function linkify(t: string, anchor: (url: string) => string, origin: string | null): string {
  let out = "";
  let last = 0;
  for (const m of t.matchAll(BARE_URL)) {
    const url = m[0].replace(/[.,;:!?)\]']+$/, "");
    if (!origin || originOf(url) !== origin) continue;
    out += escapeHtml(t.slice(last, m.index)) + anchor(url);
    last = m.index + url.length;
  }
  return out + escapeHtml(t.slice(last));
}

/** Public base URL for links in emails, or null when not configured. */
export function appBaseUrl(env: Record<string, string | undefined> = process.env): string | null {
  const b = env.BETTER_AUTH_URL?.trim().replace(/\/+$/, "");
  return b && /^https?:\/\//.test(b) ? b : null;
}

/** The logo <img>: height 40, width scaled from the real aspect ratio when known, never wider than 200. */
function logoImg(brand: EmailBrand): string {
  const e = escapeHtml;
  // Size unknown (a linked logo): let the browser keep the aspect ratio inside a 200 x 40 box.
  let size = "width:auto;height:auto;max-width:200px;max-height:40px";
  let attrs = 'height="40"';
  if (brand.logoSize && brand.logoSize.width > 0 && brand.logoSize.height > 0) {
    let w = Math.max(1, Math.round((40 * brand.logoSize.width) / brand.logoSize.height));
    let h = 40;
    if (w > 200) {
      w = 200;
      h = Math.max(1, Math.round((200 * brand.logoSize.height) / brand.logoSize.width));
    }
    attrs = `width="${w}" height="${h}"`;
    size = `height:${h}px;width:${w}px;max-width:200px`;
  }
  // A fixed light chip, never restyled in dark mode, so a dark logo on a transparent background stays visible (and its alt text stays dark on it).
  return (
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="#ffffff" style="background:#ffffff;border-radius:8px;padding:6px 8px">` +
    `<img src="${e(brand.logoUrl!)}" alt="${e(brand.agencyName)}" ${attrs} style="${size};display:block;border:0;font:600 15px/20px ${FONT_BODY};color:${LIGHT.text}">` +
    `</td></tr></table>`
  );
}

export type EmailBlock =
  /** A bullet list, with an optional lead-in line. */
  | { list: string[]; label?: string }
  /** A bullet list where each item is a line of text followed by its link (a link that is not http(s) is left as text only). */
  | { links: Array<{ text: string; url: string }>; label?: string }
  /** Compact lines, one per row, tight spacing. */
  | { lines: string[] }
  /** Preformatted text: line breaks and spaces kept, no monospace. */
  | { pre: string };

export type EmailContent = {
  heading: string;
  paragraphs: string[];
  /** Shown after the paragraphs and before the button. */
  blocks?: EmailBlock[];
  /** At most one button. */
  cta?: { label: string; url: string };
  /** Why the person gets this email: small, muted, under the card. */
  footer?: string[];
  /** An already-escaped HTML footer with its text twin (the review request's legal notice), shown under `footer`. */
  legal?: { html: string; text: string };
};

/**
 * One HTML + text email for every message the product sends. Tables and inline styles only (the one <style> block holds the
 * dark-mode and phone-width rules), no remote fonts or images of our own. Every dynamic value is escaped; colours are re-validated.
 * Platform brand: the OpenGMB look. Any other brand: neutral agency mail (agency logo or name, agency colour on the button only).
 */
export function renderBrandedEmail(brand: EmailBrand, content: EmailContent) {
  const platform = brand.platform === true;
  const e = escapeHtml;
  const agencyColor = brand.primaryColor && HEX.test(brand.primaryColor) ? brand.primaryColor.toLowerCase() : null;
  const button = platform ? PLATFORM_LOOK.button : (agencyColor ?? NEUTRAL.button);
  const buttonText = textOn(button);
  const link = platform ? PLATFORM_LOOK.link : NEUTRAL.link;
  const linkStyle = `color:${link};${platform ? "" : "text-decoration:underline;"}`;

  const body = (size: string, extra = "") => `font:400 ${size} ${FONT_BODY};color:${LIGHT.text};${WRAP};${extra}`;
  const appOrigin = originOf(appBaseUrl() ?? "");
  // The href is the parsed URL that passed the own-origin check, so what was checked is what a click opens; the link text stays as written.
  const anchor = (url: string) => `<a class="lnk" href="${e(new URL(url).href)}" style="${linkStyle}word-break:break-all">${e(url)}</a>`;
  const p = (t: string) => `<p class="ink" style="margin:0 0 16px;${body("16px/24px")}">${e(t)}</p>`;
  const block = (b: EmailBlock): string => {
    if ("list" in b) {
      return (
        (b.label ? p(b.label) : "") +
        `<ul class="ink" style="margin:0 0 16px;padding:0 0 0 22px;${body("16px/24px")}">` +
        b.list.map((i) => `<li style="margin:0 0 4px;${WRAP}">${e(i)}</li>`).join("") +
        `</ul>`
      );
    }
    if ("links" in b) {
      return (
        (b.label ? p(b.label) : "") +
        `<ul class="ink" style="margin:0 0 16px;padding:0 0 0 22px;${body("16px/24px")}">` +
        b.links.map((i) => `<li style="margin:0 0 8px;${WRAP}">${e(i.text)}${isHttpUrl(i.url) ? ` <a class="lnk" href="${e(i.url)}" style="${linkStyle}word-break:break-all">${e(i.url)}</a>` : ""}</li>`).join("") +
        `</ul>`
      );
    }
    if ("lines" in b) {
      return b.lines.map((l) => `<p class="ink" style="margin:0 0 4px;${body("16px/24px")}">${l === "" ? "&nbsp;" : linkify(l, anchor, appOrigin)}</p>`).join("");
    }
    return `<p class="ink" style="margin:0 0 16px;${body("14px/21px", "white-space:pre-wrap;")}">${b.pre.split("\n").map((l) => linkify(l, anchor, appOrigin)).join("<br>")}</p>`;
  };

  const header = platform
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>` +
      `<td width="32" height="32" align="center" valign="middle" bgcolor="${PLATFORM_LOOK.markBg}" style="width:32px;height:32px;border-radius:9px;background:${PLATFORM_LOOK.markBg};font:800 17px/32px ${FONT_HEAD};color:${PLATFORM_LOOK.markInk}">O</td>` +
      `<td style="padding-left:10px"><div class="ink" style="font:800 15px/16px ${FONT_HEAD};color:${LIGHT.text}">${e(brand.agencyName)}</div>` +
      `<div class="muted" style="font:400 11px/14px ${FONT_BODY};color:${LIGHT.muted}">${PLATFORM_LOOK.tagline}</div></td>` +
      `</tr></table>`
    : brand.logoUrl && (brand.logoUrl.startsWith("https://") || brand.logoUrl.startsWith("cid:"))
      ? logoImg(brand)
      : brand.agencyName && brand.agencyName.trim() !== content.heading.trim()
        ? `<div class="ink" style="font:800 17px/22px ${FONT_HEAD};color:${LIGHT.text};${WRAP}">${e(brand.agencyName)}</div>`
        : "";

  const cta = content.cta;
  // A button only for a real http(s) address; anything else is left to the text part.
  const ctaHtml = cta && isHttpUrl(cta.url)
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 20px"><tr>` +
      `<td class="btn" bgcolor="${button}" style="background:${button};border-radius:8px;padding:12px 22px">` +
      `<a href="${e(cta.url)}" style="display:inline-block;font:600 16px/20px ${FONT_BODY};color:${buttonText};text-decoration:none">${e(cta.label)}</a></td></tr></table>` +
      `<p class="muted" style="margin:0;font:400 13px/20px ${FONT_BODY};color:${LIGHT.muted};${WRAP}">If the button does not work, open ` +
      `<a class="lnk" href="${e(cta.url)}" style="${linkStyle}word-break:break-all">${e(cta.url)}</a></p>`
    : "";

  const small = (t: string, margin = "0 0 6px") => `<p class="muted" style="margin:${margin};font:400 12px/18px ${FONT_BODY};color:${LIGHT.muted};${WRAP}">${t}</p>`;
  const base = platform ? appBaseUrl() : null;
  const sender = platform
    ? `${e(brand.agencyName)} ${PLATFORM_LOOK.tagline}` +
      (base ? `, <a class="lnk" href="${e(base)}" style="${linkStyle}">${e(base.replace(/^https?:\/\//, ""))}</a>` : "")
    : e(brand.agencyName);
  const footerHtml =
    (content.footer ?? []).map((f) => small(e(f))).join("") +
    (content.legal ? `<div class="muted" style="font:400 12px/18px ${FONT_BODY};color:${LIGHT.muted};${WRAP}">${content.legal.html}</div>` : "") +
    small(sender, "0");

  const dark = platform
    ? `.btn{background:${PLATFORM_LOOK.dark.button} !important}.btn a{color:${PLATFORM_LOOK.dark.buttonText} !important}.lnk{color:${PLATFORM_LOOK.dark.link} !important}`
    : `${agencyColor ? "" : `.btn{background:${DARK.text} !important}.btn a{color:${NEUTRAL.button} !important}`}.lnk{color:${DARK.text} !important}`;
  const style =
    `@media (prefers-color-scheme: dark){.bg{background:${DARK.ground} !important}.card{background:${DARK.card} !important;border-color:${DARK.border} !important}` +
    `.ink{color:${DARK.text} !important}.muted{color:${DARK.muted} !important}${dark}}` +
    `@media (max-width:480px){.pad{padding:24px 20px !important}}`;

  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">` +
    `<title>${e(content.heading)}</title><style>${style}</style></head>` +
    `<body class="bg" style="margin:0;padding:0;background:${LIGHT.ground}">` +
    `<table role="presentation" class="bg" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${LIGHT.ground}"><tr><td align="center" style="padding:28px 12px">` +
    `<!--[if mso]><table role="presentation" width="560" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px">` +
    (header ? `<tr><td style="padding:0 4px 16px">${header}</td></tr>` : "") +
    `<tr><td class="card pad" style="background:${LIGHT.card};border:1px solid ${LIGHT.border};border-radius:12px;padding:32px;${WRAP}">` +
    `<h1 class="ink" style="margin:0 0 16px;font:800 22px/28px ${FONT_HEAD};color:${LIGHT.text};${WRAP}">${e(content.heading)}</h1>` +
    content.paragraphs.map(p).join("") +
    (content.blocks ?? []).map(block).join("") +
    ctaHtml +
    `</td></tr>` +
    `<tr><td style="padding:20px 4px 0">${footerHtml}</td></tr>` +
    `</table>` +
    `<!--[if mso]></td></tr></table><![endif]-->` +
    `</td></tr></table></body></html>`;

  const bulletsOrLines = (b: EmailBlock): string[] =>
    "list" in b
      ? [...(b.label ? [b.label] : []), ...b.list.map((i) => `- ${i}`)]
      : "links" in b
        ? ["", ...(b.label ? [b.label] : []), ...b.links.map((i) => `- ${i.text} ${i.url}`), ""]
        : "lines" in b
          ? b.lines
          : [b.pre];
  const text = [
    content.heading,
    "",
    ...content.paragraphs,
    ...(content.blocks ?? []).flatMap(bulletsOrLines),
    ...(cta ? ["", `${cta.label}: ${cta.url}`] : []),
    "",
    ...(content.footer ?? []),
    platform ? `${brand.agencyName} ${PLATFORM_LOOK.tagline}${base ? `, ${base}` : ""}` : brand.agencyName,
    ...(content.legal ? ["", content.legal.text] : []),
  ].join("\n");
  return { html, text };
}
