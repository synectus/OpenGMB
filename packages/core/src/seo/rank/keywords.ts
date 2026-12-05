import { SEO_RANK } from "../../config/seo";
import { normalizeSeed } from "../keywords/estimate";

export type RankKeywordRefusal = { keyword: string; reason: "operator" | "too_long" };

/** A search operator such as site: or intitle: (the provider charges 5 times for these). */
const OPERATOR = /(^|\s)-?[a-z_]+:\S/i;

/**
 * Normalise (trim, lower case, collapse spaces) and de-duplicate by that same key, which is also the key volumes
 * and provider answers are matched on. Order of first appearance is kept.
 */
export function normalizeRankKeywords(input: string[]): { keywords: string[]; refused: RankKeywordRefusal[] } {
  const seen = new Set<string>();
  const keywords: string[] = [];
  const refused: RankKeywordRefusal[] = [];
  for (const raw of input) {
    const k = normalizeSeed(raw);
    if (!k) continue;
    if (OPERATOR.test(k)) {
      refused.push({ keyword: k, reason: "operator" });
      continue;
    }
    if (k.length > SEO_RANK.maxKeywordChars) {
      refused.push({ keyword: k, reason: "too_long" });
      continue;
    }
    if (seen.has(k)) continue;
    seen.add(k);
    keywords.push(k);
  }
  return { keywords, refused };
}

/** The provider decodes "%##" and turns "+" into a space in task_post keywords, so send them escaped. */
export function encodeForProvider(keyword: string): string {
  return keyword.replace(/%/g, "%25").replace(/\+/g, "%2B");
}
