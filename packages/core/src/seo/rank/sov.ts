import { SEO_RANK } from "../../config/seo";

export type SovInput = { v: number | null; p: number | null; collected: boolean };
export type SovResult = { percent: number; basis: "volume" | "equal"; counted: number; resultsMissing: number };

const weight = (p: number | null): number => (p !== null && p >= 1 && p <= SEO_RANK.sov.weights.length ? SEO_RANK.sov.weights[p - 1]! : 0);

/**
 * Share of voice: 100 x sum(v x w(p)) / sum(v x w(1)) over the keywords that came back. Keywords without a volume are
 * left out when any keyword has one; when none has, every collected keyword counts 1. Null when nothing came back.
 * `model` is stored with each check; only one model exists so far.
 */
export function shareOfVoice(rows: SovInput[], model: string): SovResult | null {
  if (model !== SEO_RANK.sov.model) throw new Error(`Unknown share-of-voice model ${model}`);
  const got = rows.filter((r) => r.collected);
  const resultsMissing = rows.length - got.length;
  if (got.length === 0) return null;
  const withVolume = got.filter((r) => r.v !== null && r.v > 0);
  const basis = withVolume.length > 0 ? "volume" : "equal";
  const counted = basis === "volume" ? withVolume : got;
  let num = 0;
  let den = 0;
  for (const r of counted) {
    const v = basis === "volume" ? r.v! : 1;
    num += v * weight(r.p);
    den += v * weight(1);
  }
  return { percent: Math.round((100 * num) / den * 100) / 100, basis, counted: counted.length, resultsMissing };
}
