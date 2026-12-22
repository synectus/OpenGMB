import { randomBytes } from "node:crypto";
import { SEO_INDEXNOW } from "../../config/seo";
import { safeFetch } from "../../citations/safe-fetch";

/** SEO17. IndexNow protocol pieces: the key, the key file and the submit call. Facts and their source: SEO_INDEXNOW. */

/** A new key: 32 hex characters (inside the documented 8 to 128 of a-z, A-Z, 0-9 and dash). */
export const newIndexNowKey = (): string => randomBytes(SEO_INDEXNOW.generatedKeyLength / 2).toString("hex");

export const isValidIndexNowKey = (k: string) => k.length >= SEO_INDEXNOW.keyMinLength && k.length <= SEO_INDEXNOW.keyMaxLength && /^[A-Za-z0-9-]+$/.test(k);

/** What the customer hosts: the file name, the URL it must answer at, and its whole content (only the key). */
export const keyFileFor = (host: string, key: string) => ({ fileName: `${key}.txt`, fileUrl: `https://${host}/${key}.txt`, fileContent: key });

/** The hosts of a site that may be submitted: its domain and its www form (the stored domain drops "www."). */
export const hostsOfSite = (domain: string) => [domain, `www.${domain}`];

export type KeyFileCheck = { ok: true } | { ok: false; reason: "not_found" | "not_text" | "mismatch" | "unreachable"; status?: number };
export type PostResult = { status: number; retryAfterSeconds: number | null } | { status: null; error: string };

export type IndexNowDeps = {
  /** Read the key file as text (SSRF-guarded in production). */
  fetchKeyFile: (url: string) => Promise<{ ok: true; text: string } | { ok: false; reason: string; status?: number }>;
  post: (body: { host: string; key: string; keyLocation?: string; urlList: string[] }) => Promise<PostResult>;
};

export const liveDeps: IndexNowDeps = {
  async fetchKeyFile(url) {
    const r = await safeFetch(url, { plainText: true, limits: { userAgent: SEO_INDEXNOW.userAgent, timeoutMs: SEO_INDEXNOW.timeoutMs, maxBytes: SEO_INDEXNOW.keyFileMaxBytes, maxRedirects: SEO_INDEXNOW.maxRedirects } });
    return r.ok ? { ok: true, text: r.html } : { ok: false, reason: r.reason, ...(r.status ? { status: r.status } : {}) };
  },
  async post(body) {
    try {
      const res = await fetch(SEO_INDEXNOW.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8", "user-agent": SEO_INDEXNOW.userAgent },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(SEO_INDEXNOW.timeoutMs),
        redirect: "error",
      });
      const ra = Number(res.headers.get("retry-after"));
      await res.arrayBuffer().catch(() => null);
      return { status: res.status, retryAfterSeconds: Number.isFinite(ra) && ra > 0 ? ra : null };
    } catch (e) {
      return { status: null, error: e instanceof Error ? e.name : "network" };
    }
  },
};

let deps: IndexNowDeps = liveDeps;
export const indexNowDeps = (): IndexNowDeps => deps;
/** Test seam: no network in tests. */
export function setIndexNowDepsForTests(d: IndexNowDeps | null) {
  deps = d ?? liveDeps;
}

/** The engine must see the key file before we submit: it loads, and its content is exactly the key. */
export async function checkKeyFile(host: string, key: string, d: IndexNowDeps = deps): Promise<KeyFileCheck> {
  const r = await d.fetchKeyFile(keyFileFor(host, key).fileUrl);
  if (!r.ok) {
    if (r.status === 404 || r.status === 410) return { ok: false, reason: "not_found", status: r.status };
    if (r.reason === "not_html") return { ok: false, reason: "not_text", ...(r.status ? { status: r.status } : {}) };
    return { ok: false, reason: "unreachable", ...(r.status ? { status: r.status } : {}) };
  }
  return r.text.trim() === key ? { ok: true } : { ok: false, reason: "mismatch" };
}

export type Outcome = "accepted" | "pending_validation" | "key_not_hosted" | "key_rejected" | "bad_request" | "urls_rejected" | "rate_limited" | "failed";

/** Our word for each documented response code (SEO_INDEXNOW). */
export function outcomeOf(status: number | null): Outcome {
  switch (status) {
    case 200:
      return "accepted";
    case 202:
      return "pending_validation";
    case 400:
      return "bad_request";
    case 403:
      return "key_rejected";
    case 422:
      return "urls_rejected";
    case 429:
      return "rate_limited";
    default:
      return "failed";
  }
}

export type RefusedReason = "invalid_url" | "not_http" | "not_allowed";

/** Split submitted URLs: valid http(s) URLs by host (no userinfo, default port only, no #fragment), and the ones refused with a reason. */
export function groupUrls(urls: string[]): { byHost: Map<string, string[]>; refused: { url: string; reason: RefusedReason }[] } {
  const byHost = new Map<string, string[]>();
  const refused: { url: string; reason: RefusedReason }[] = [];
  const seen = new Set<string>();
  for (const raw of urls) {
    let u: URL;
    try {
      u = new URL(raw.trim());
    } catch {
      refused.push({ url: raw, reason: "invalid_url" });
      continue;
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") {
      refused.push({ url: raw, reason: "not_http" });
      continue;
    }
    // The key file is read at https://<host>/..., so another port or a login in the address is not the site the key proves.
    if (u.username || u.password || u.port !== "") {
      refused.push({ url: raw, reason: "not_allowed" });
      continue;
    }
    u.hash = "";
    if (seen.has(u.href)) continue;
    seen.add(u.href);
    byHost.set(u.hostname, [...(byHost.get(u.hostname) ?? []), u.href]);
  }
  return { byHost, refused };
}
