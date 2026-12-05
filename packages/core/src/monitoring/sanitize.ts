import { scrubMessage } from "./credential-scrub";

export { MAX_MESSAGE_CHARS } from "./credential-scrub";

/**
 * FX12 (owner decision, 2026-11-27): a message that is safe to store and email. Only credentials are removed (see credential-scrub.ts);
 * emails, ids, URLs and customer text stay, because an error nobody can read cannot be fixed. Cut to MAX_MESSAGE_CHARS.
 */
export function sanitizeMessage(raw: string): string {
  return scrubMessage(raw);
}

const SHAPE_CUT = 300;

/**
 * The message with everything that varies per customer or per call replaced (urls, emails, ids, long tokens, digits), for the
 * fingerprint only: the same bug keeps one error row however many customers hit it. Never stored or shown.
 */
export function messageShape(raw: string): string {
  return raw
    .slice(0, SHAPE_CUT * 4) // bounded before any pattern runs
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, "<url>")
    .replace(/\bBearer\s+\S+/gi, "Bearer <redacted>")
    .replace(
      /\b((?:password|passwd|secret|token|api[_-]?key|authorization|key)\w*)\s*[=:]\s*\S+/gi,
      "$1=<redacted>",
    )
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<email>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, "<redacted>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, SHAPE_CUT);
}

/** A number that identifies a failure and must stay literal in a fingerprint: an HTTP status, a React error number, a provider error code. */
const KEEP_NUMBER = /\b((?:status(?: code)?|http\/?\d?(?:\.\d)?|error #?|code)\s*:?\s*)(\d{3})\b/gi;
const PRIVATE_DIGIT = 0xe000;

/**
 * The message as a group key: ids, uuids, emails, urls and long numbers replaced (messageShape), every other number replaced by N, but
 * an HTTP status or error number (`status code 404`, `Minified React error #418`) kept, so 404 and 503 are different bugs.
 */
export function stableShape(raw: string): string {
  // A failed query's bound values differ per customer and are not part of the bug: cut at them before anything else.
  const params = raw.indexOf("\nparams:");
  const hidden = messageShape(params >= 0 && raw.includes("Failed query:") ? raw.slice(0, params) : raw).replace(KEEP_NUMBER, (_m, head: string, digits: string) => head + [...digits].map((d) => String.fromCharCode(PRIVATE_DIGIT + Number(d))).join(""));
  return hidden.replace(/\d+/g, "N").replace(/[\ue000-\ue009]/g, (c) => String(c.charCodeAt(0) - PRIVATE_DIGIT));
}

/** How many stack frames of our own code identify a bug: one frame merges every function in a file (and, under Next, in a chunk). */
export const GROUP_FRAMES = 3;

/** The group key parts: error type, stable message shape, and the top GROUP_FRAMES of our own frames as file:function. */
export function groupParts(type: string, message: string, frames: readonly string[]): string[] {
  return [type, stableShape(message), ...frames.slice(0, GROUP_FRAMES)];
}

/**
 * Whether a frame's file is bundler output (a Next/Turbopack/webpack chunk): its file name carries a content hash that changes with every
 * deploy and its function names are minified, so such a frame says nothing stable about where the bug is. Real source files (the worker and
 * mcp under tsx, or paths a source map restored) are not bundled.
 */
export function isBundledPath(path: string): boolean {
  return /(?:^|[\\/])\.next[\\/]|\/_next\/|\[root-of-the-server\]|\._\.js(?:[?#]|$)|^webpack-internal:|^app:\/\/\/_next|(?:^|[\\/])chunks[\\/]/.test(path);
}
