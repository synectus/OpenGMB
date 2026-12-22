import type { Db, Tx } from "@opengmb/db";
import { loadByoCredentials } from "../../geogrid/byo";
import type { RankSource } from "../../geogrid/drivers/source";
import { fixtureKeywordTransport, liveKeywordTransport, type SeoRunTransport } from "../keywords/transport";

/**
 * The transport one finder search uses: offline sample data without a key, the organization's own key when it has one (and never ours
 * as a fallback when that key is gone), our key otherwise. Tests replace this module.
 */
export async function businessTransport(db: Db | Tx, orgId: string, p: { byo: boolean; source: RankSource }): Promise<SeoRunTransport | null> {
  if (p.source === "fixture") return fixtureKeywordTransport();
  if (!p.byo) return liveKeywordTransport();
  const key = await loadByoCredentials(db, orgId);
  return key ? liveKeywordTransport({ credentials: async () => key }) : null;
}
