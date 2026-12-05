/**
 * FX12 (owner decision, 2026-11-27, reverses OBS1/OBS2): an error report must be useful for debugging. Only the owner's team reads one (GlitchTip is
 * self-hosted, System health is platform-admin only), so customer text, emails, ids and URLs go through unchanged. The ONE thing removed is a
 * credential that would let someone act as us or as a customer: Authorization/Cookie headers, bearer, OAuth and session tokens, auth codes,
 * API keys, passwords, webhook signing secrets, encryption keys, database passwords and full card numbers.
 *
 * This is the single scrubber for the web server, the browser, the worker, mcp, the stored `error_events` rows and the alert emails.
 * It imports only a constant list of token shapes (credential-scrub-private.ts), so the browser bundle may use it. Removal is by key name (anywhere in nested objects, headers, query strings) and by
 * value shape (Bearer ..., sk-..., ghp_..., ya29., JWT, user:PASSWORD@host, a Luhn-valid card number).
 */

import { PRIVATE_TOKEN_SHAPES } from "./credential-scrub-private";

/** Longest message or string value kept. 4000 characters holds a full provider error body; the old cut was 300. */
export const MAX_MESSAGE_CHARS = 4000;
const MAX_DEPTH = 12;
const MAX_ITEMS = 500;
export const REDACTED = "<redacted>";

const MAX_KEY_CHARS = 100;

/** Whether an object key (or query parameter) names a credential. `tokens` (a credit count) and `keyword` are not credentials. */
export function isSecretKey(key: string): boolean {
  const norm = key
    .slice(0, MAX_KEY_CHARS)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[-.\s]+/g, "_");
  if (/(?:^|_)(?:page|next_page|cursor|sync|continuation|resume)_?token$/.test(norm)) return false; // a paging cursor, not a credential
  return /(?:^|_)(?:authorization|cookies?|set_cookie|password|passwd|pwd|passphrase|pass_phrase|secret|secret_key|token|api_?key|apikey|access_key|signing_key|signature|private_?key|encryption_?key|checkpoint_?key|auth_?code|code_?verifier|otp|totp_?code|backup_?codes?|session_?id|credentials?|sig)(?:_(?:enc|encrypted|ciphertext))?$/.test(norm);
}

// No scan from every word boundary: the keyword itself is the anchor, so matching is linear in the text. The name before it is read in the replacer.
const KEY_WORDS = "password|passwd|pwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|signing[_-]?key|authorization|cookies?|set-cookie|signature|private[_-]?key|encryption[_-]?key|checkpoint[_-]?key|auth[_-]?code|code[_-]?verifier|backup[_-]?codes?|totp[_-]?code|otp";
const BEARER = "(?:(?:Bearer|Basic|Token)\\s+)?";
const QUOTED = `(?:"(?:[^"\\\\]|\\\\.)*(?:"|$)|'(?:[^'\\\\]|\\\\.)*(?:'|$))`;
// A quoted value may run to the end of the (cut) input: a secret that crosses the cut loses its closing quote and must still go.
// An unquoted value stops at whitespace, except after `password:` / `secret:`, where it runs to the end of the line (`password: two words`).
const SPOKEN = "password|passwd|pwd|passphrase|secret";
const KEY_VALUE = new RegExp(
  `(?:${SPOKEN})\\b["']?\\s*:\\s*${BEARER}(?:${QUOTED}|[^\\n&,;"')}\\]]+)` +
    `|(?:${KEY_WORDS})\\b["']?\\s*[=:]\\s*${BEARER}(?:${QUOTED}|[^\\s&,;"')}\\]]+)`,
  "gi",
);
/** `"key":"RESEND_API_KEY","value":"..."` in text: the value is as secret as the setting named next to it. */
const JSON_PAIR = /("(?:key|name|id|integration|setting)"\s*:\s*"([A-Za-z0-9_.-]{1,80})"\s*,\s*"value"\s*:\s*")((?:[^"\\]|\\.)*(?:"|$))/g;
const COOKIE_LINE = /\b((?:set-)?cookie\s*[:=]\s*)[^\n]+/gi;
const URL_IN_TEXT = /[a-z][a-z0-9+.-]{0,20}:\/\/[^\s'"<>)\]]+/gi; // scheme length bounded: no quadratic scan
/** The secret segment of a public token route (/invite/[token], /r/[token], /e/[token], /m/[token]). Applied to paths of any length. */
const TOKEN_PATH = /(\/(?:invite|r|e|m)\/)(?!\[|<token>)[A-Za-z0-9_.~%-]+/g;
const TOKEN_PATH_IN_TEXT = /(?<![\w])(\/(?:invite|r|e|m)\/)(?!\[|<token>)[A-Za-z0-9_-]{16,}/g;
const TOKEN_SHAPES: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, // replaced separately to keep the word
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bya29\.[A-Za-z0-9._-]+/g,
  /\b1\/\/0[A-Za-z0-9_-]{20,}/g, // Google refresh token
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]*)?/g, // JWT
  /\bsgmb_[A-Za-z0-9_-]{16,}/g, // our API tokens
  ...PRIVATE_TOKEN_SHAPES,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bwhsec_[A-Za-z0-9+/=]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];
/** 13-19 digits, plain or in groups (4-4-4-n, 4-6-5) joined by one repeated space or hyphen; never part of a longer word or a hyphenated id (a uuid). */
const CARD = /(?<![\w-])(?:[2-68]\d{12,18}|[2-68]\d{3}([ -])\d{4}\1\d{4}\1\d{1,7}|[2-68]\d{3}([ -])\d{6}\2\d{5})(?![\w-])/g;

function luhn(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

/**
 * Card networks by leading digits and length (Visa, Mastercard, Amex, Discover, Diners, JCB, UnionPay, RuPay), then Luhn. A bare
 * 13-19 digit Luhn pass is not enough: a 19-digit Google id passes Luhn one time in ten and must not be mistaken for a card.
 */
const CARD_NETWORKS: readonly RegExp[] = [
  /^4(?:\d{12}|\d{15}|\d{18})$/, // Visa
  /^(?:5[1-5]\d{2}|2(?:2[2-9]\d|[3-6]\d{2}|7[01]\d|720))\d{12}$/, // Mastercard
  /^3[47]\d{13}$/, // American Express
  /^(?:6011|64[4-9]\d|65\d{2})\d{8,15}$/, // Discover, RuPay 65
  /^(?:3(?:0[0-5]|[68]\d)\d{11,16})$/, // Diners
  /^35\d{14,17}$/, // JCB
  /^62\d{14,17}$/, // UnionPay
  /^(?:60|81|82|508)\d{13,14}$/, // RuPay
];
function isCardNumber(digits: string): boolean {
  return digits.length >= 13 && digits.length <= 19 && CARD_NETWORKS.some((re) => re.test(digits)) && luhn(digits);
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function scrubParams(qs: string, oauthCallback: boolean): string {
  return qs
    .split("&")
    .map((p) => {
      const i = p.indexOf("=");
      if (i < 0) return p;
      const k = safeDecode(p.slice(0, i));
      return isSecretKey(k) || (oauthCallback && k === "code") ? `${p.slice(0, i)}=${REDACTED}` : p;
    })
    .join("&");
}

/**
 * Webhook capability URLs: whoever holds one can post as the customer, so the path (and a query token) is a credential. The host stays.
 * Discord, Slack, Zapier, Make, Microsoft Teams / Power Automate (Logic Apps) and Google Chat.
 */
const WEBHOOK_HOST = /^(?:(?:ptb\.|canary\.)?discord(?:app)?\.com|hooks\.slack\.com|hooks\.zapier\.com|hook\.(?:[a-z0-9-]+\.)?make\.com|hook\.integromat\.com|outlook\.office(?:365)?\.com|(?:[a-z0-9-]+\.)*webhook\.office\.com|(?:[a-z0-9.-]+\.)?logic\.azure\.com|[a-z0-9.-]*\.powerplatform\.com|chat\.googleapis\.com)$/i;
const WEBHOOK_PATH = /^\/(?:api\/webhooks\/|services\/|hooks\/|webhook|workflows\/|powerautomate\/|v1\/spaces\/|[A-Za-z0-9_-]{16,})/i;

/** `https://host/<redacted>`: the scheme and host of a URL whose path is a secret. */
export function hostOnlyUrl(url: string): string {
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)/i.exec(url);
  return m ? `${m[1]!.replace(/\/\/[^@/]*@/, "//")}/${REDACTED}` : REDACTED;
}

/** A URL with its credentials removed: the userinfo password, secret query parameters, the OAuth `code` on a callback, a secret in the fragment. Path, host and the rest of the query stay. */
export function scrubUrl(url: string): string {
  let rest = (url.length > MAX_SCAN_CHARS ? url.slice(0, MAX_SCAN_CHARS) : url).replace(/^([a-z][a-z0-9+.-]*:\/\/[^:/@\s?#]*):[^@/\s?#]+@/i, `$1:${REDACTED}@`);
  let hash = "";
  const h = rest.indexOf("#");
  if (h >= 0) {
    hash = rest.slice(h);
    rest = rest.slice(0, h);
  }
  let query = "";
  const q = rest.indexOf("?");
  if (q >= 0) {
    query = rest.slice(q + 1);
    rest = rest.slice(0, q);
  }
  rest = rest.replace(TOKEN_PATH, "$1<token>");
  const host = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@?#]*@)?([^/:?#]*)(?::\d+)?(\/[^?#]*)?/i.exec(rest);
  if (host && WEBHOOK_HOST.test(host[1]!) && host[2] && WEBHOOK_PATH.test(host[2])) {
    return hostOnlyUrl(rest);
  }
  const oauth = /callback|oauth|authorize/i.test(rest) || /(?:^|&)state=/.test(query);
  const outQuery = query ? `?${scrubParams(query, oauth)}` : q >= 0 ? "?" : "";
  const outHash = hash.includes("=") ? `#${scrubParams(hash.slice(1), true)}` : hash;
  return `${rest}${outQuery}${outHash}`;
}

/** Text longer than this is cut BEFORE any pattern runs, so cost never depends on how much a caller sends (a megabyte of input cannot stall the loop). */
const MAX_SCAN_CHARS = MAX_MESSAGE_CHARS + 512;
const OAUTH_HINT = /code_verifier|[?&\s]state=|grant_type=|redirect_uri=/i;
const OAUTH_CODE = /(^|[?&\s,;])(code=)[^\s&,;]+/g;
const VERIFIER = /(code[_-]?verifier=)[^\s&,;]+/gi;

/** Removes credentials from free text by value shape and by `name=value` / `"name":"value"` form. Everything else is returned unchanged. */
export function scrubCredentials(text: string): string {
  let s = text.length > MAX_SCAN_CHARS ? text.slice(0, MAX_SCAN_CHARS) : text;
  // drizzle's `Failed query: <sql>\nparams: <every bound value>`: the SQL stays, the values go (a token lookup binds the raw token).
  const failed = s.indexOf("Failed query:");
  if (failed >= 0) {
    const params = s.indexOf("\nparams:", failed);
    if (params >= 0) s = `${s.slice(0, params)}\nparams: ${REDACTED}`;
  }
  // postgres: a failing row, a rejected literal
  s = s.replace(/Failing row contains.*/g, `Failing row contains ${REDACTED}`);
  s = s.replace(/((?:invalid input (?:value for enum [\w.]+|syntax for type [\w ]+)|date\/time field value out of range|malformed array literal|invalid [a-z ]+ value|value too long for type [\w ()]+)): "[^\n]*"/g, `$1: "${REDACTED}"`);
  s = s.replace(/\bToken "[^"\n]*" is invalid/g, `Token "${REDACTED}" is invalid`);
  // postgres detail: `Key (link_token)=(abc) already exists`
  // greedy to the last ")" of the line: a value that holds ")" must not leave its tail
  s = s.replace(/\bKey \(([^)]{1,100})\)=\((.*)\)/g, (m, col: string) => (isSecretKey(col) || /token|secret|hash|key/i.test(col) ? `Key (${col})=(${REDACTED})` : m));
  s = s.replace(JSON_PAIR, (m, head: string, name: string) => (isSecretKey(name) ? `${head}${REDACTED}"` : m));
  s = s.replace(URL_IN_TEXT, (m) => scrubUrl(m));
  s = s.replace(TOKEN_PATH_IN_TEXT, "$1<token>");
  s = s.replace(TOKEN_SHAPES[0]!, `Bearer ${REDACTED}`);
  for (const re of TOKEN_SHAPES.slice(1)) s = s.replace(re, REDACTED);
  s = s.replace(COOKIE_LINE, `$1${REDACTED}`); // a whole cookie header: every cookie on the line, not only the first
  s = s.replace(KEY_VALUE, (m: string, offset: number, whole: string) => {
    const word = /^[\w-]+/.exec(m)?.[0] ?? "";
    const name = /[\w.-]*$/.exec(whole.slice(Math.max(0, offset - 40), offset))![0] + word;
    if (!isSecretKey(name)) return m; // a paging cursor such as pageToken
    const head = /^[^=:]*[=:]\s*/.exec(m)![0];
    if (/^\$\d+\b/.test(m.slice(head.length))) return m; // SQL: `"link_token" = $1` names a parameter, not a value
    return `${head}${/^["']/.test(m.slice(head.length)) ? `"${REDACTED}"` : REDACTED}`;
  });
  s = s.replace(VERIFIER, `$1${REDACTED}`);
  if (OAUTH_HINT.test(s)) s = s.replace(OAUTH_CODE, `$1$2${REDACTED}`);
  s = s.replace(CARD, (m) => {
    const digits = m.replace(/\D/g, "");
    return isCardNumber(digits) ? "<card>" : m;
  });
  return s;
}

/** Cuts to MAX_MESSAGE_CHARS (no scrubbing): for text whose parts were each scrubbed already. */
export function capMessage(s: string): string {
  return cap(s);
}

function cap(s: string): string {
  return s.length > MAX_MESSAGE_CHARS ? `${s.slice(0, MAX_MESSAGE_CHARS - 1)}…` : s;
}

/** An error message made safe to store, email or send: credentials removed, trimmed, cut to MAX_MESSAGE_CHARS. */
export function scrubMessage(raw: string): string {
  return cap(scrubCredentials(raw).trim());
}

/** A field that holds the NAME of a setting next to its VALUE (`{ key: "RESEND_API_KEY", value: "..." }`): the value is as secret as the name says. */
const NAME_FIELDS = ["key", "name", "setting", "field", "param", "id", "integration", "variable", "env"];
const VALUE_FIELDS = new Set(["value", "val", "newValue", "new_value"]);
const MAX_NODES = 5000;
/** All the text one scrubDeep call will scan: bounds the work however it is spread over the tree. */
const MAX_TOTAL_CHARS = 200_000;

/** A copy of `value` with every credential removed (by key name at any depth, by value shape in every string). Cycles, depth, size and total work are bounded. */
export function scrubDeep(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet(), budget: { n: number; chars: number } = { n: 0, chars: 0 }): unknown {
  if (++budget.n > MAX_NODES) return "[truncated]";
  if (typeof value === "string") {
    budget.chars += Math.min(value.length, MAX_SCAN_CHARS);
    return budget.chars > MAX_TOTAL_CHARS ? "[truncated]" : cap(scrubCredentials(value));
  }
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return typeof value === "function" || typeof value === "symbol" ? undefined : value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  if (seen.has(value)) return "[circular]";
  if (depth >= MAX_DEPTH) return "[too deep]";
  seen.add(value);
  try {
    // [["RESEND_API_KEY", "value"]]: a name/value tuple
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && isSecretKey(value[0]) && value[1] !== null && value[1] !== undefined && typeof value[1] !== "boolean") return [value[0], REDACTED];
    if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((v) => scrubDeep(v, depth + 1, seen, budget));
    const src = value instanceof Error ? { name: value.name, message: value.message, stack: value.stack, ...(value as unknown as Record<string, unknown>) } : (value as Record<string, unknown>);
    const oauthBody = "state" in src || "redirect_uri" in src || "redirectUri" in src || "grant_type" in src;
    const secretName = NAME_FIELDS.some((f) => typeof src[f] === "string" && isSecretKey(src[f] as string));
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(src).slice(0, MAX_ITEMS)) {
      const v = src[k];
      const secret = isSecretKey(k) || (oauthBody && k === "code") || (secretName && VALUE_FIELDS.has(k));
      if (secret && v !== null && v !== undefined && typeof v !== "boolean") out[k] = REDACTED; // any value: a numeric otp or password is as secret as a string
      else out[k] = scrubDeep(v, depth + 1, seen, budget);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}
