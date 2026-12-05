import { domainToASCII } from "node:url";

export type SiteDomainResult = { ok: true; domain: string } | { ok: false; reason: string };

const PRIVATE_SUFFIX = /\.(local|internal|lan|home\.arpa)$/;
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * A site's domain as stored: lower case, no scheme, userinfo, path, port, trailing dot or one leading "www.", in ASCII
 * (punycode). Subdomains are kept. IP addresses, localhost and single labels are refused (DataForSEO cannot rank them).
 */
export function normalizeSiteDomain(input: string): SiteDomainResult {
  let host = input.trim().toLowerCase();
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  host = host.replace(/^[^@/]*@/, "");
  host = host.split(/[/?#]/)[0]!;
  if (host.startsWith("[")) return { ok: false, reason: "An IP address is not a website name" };
  host = host.replace(/:\d*$/, "").replace(/\.$/, "").replace(/^www\./, "");
  if (!host) return { ok: false, reason: "Enter a website name, for example example.com" };
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) return { ok: false, reason: "An IP address is not a website name" };
  const ascii = domainToASCII(host);
  if (!ascii) return { ok: false, reason: "That is not a valid website name" };
  if (ascii.length > 253) return { ok: false, reason: "That website name is too long" };
  if (ascii === "localhost" || ascii.endsWith(".localhost")) return { ok: false, reason: "A local address cannot be checked" };
  const labels = ascii.split(".");
  if (PRIVATE_SUFFIX.test(ascii)) return { ok: false, reason: "A private network address cannot be checked" };
  if (labels.length < 2) return { ok: false, reason: "Enter a full website name, for example example.com" };
  if (!labels.every((l) => LABEL.test(l))) return { ok: false, reason: "That is not a valid website name" };
  // domainToASCII turns 127.1, 0x7f.1, 0177.0.0.1 and 2130706433 into dotted IPv4: a real name never ends in a number
  if (/^\d+$/.test(labels[labels.length - 1]!)) return { ok: false, reason: "An IP address is not a website name" };
  return { ok: true, domain: ascii };
}

/** True when `domain` is a subdomain of `site` (both normalised): the dot boundary matters, `notsite.example` is not part of `site.example`. */
export const isSubdomainOf = (domain: string, site: string) => domain.endsWith(`.${site}`);
