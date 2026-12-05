import { normalizeSiteDomain } from "../sites/domain";

export type OrganicItem = { rank: number; domain?: string | null; url?: string | null };

const host = (d: string | null | undefined): string | null => {
  if (!d) return null;
  const r = normalizeSiteDomain(d);
  return r.ok ? r.domain : null;
};

/**
 * The site's best organic position. Only the exact host (with or without www) counts: a subdomain is its own site,
 * as in SEO5. The lowest rank wins when the site appears several times.
 */
export function siteMatch(items: OrganicItem[], siteDomain: string): { position: number; url: string | null } | null {
  const want = host(siteDomain);
  if (!want) return null;
  let best: OrganicItem | null = null;
  for (const it of items) {
    if (host(it.domain) !== want) continue;
    if (!best || it.rank < best.rank) best = it;
  }
  return best ? { position: best.rank, url: best.url ?? null } : null;
}
