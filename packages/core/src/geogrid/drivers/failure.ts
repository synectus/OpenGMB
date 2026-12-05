import { classifyDfsCode, classifyStatus, reportProviderFailure, type Payer } from "../../monitoring/provider-failures";
import { platformDataForSeoCredentials } from "./source";

/** Platform only when the credentials function IS ours (by identity); an organization's own key (BYO) is the customer's cost and problem. */
export const dfsPayer = (credentials: unknown): Payer => (credentials === platformDataForSeoCredentials ? "platform" : "customer");

/** The failing DataForSEO body code: the top-level status_code unless it is OK (20000), else the first task's. Undefined when none. */
export function dfsBodyCode(json: unknown): number | undefined {
  const j = json as { status_code?: unknown; tasks?: { status_code?: unknown }[] } | null;
  const top = j?.status_code;
  if (typeof top === "number" && top !== 20000) return top;
  const task = j?.tasks?.[0]?.status_code;
  return typeof task === "number" ? task : undefined;
}

/**
 * OBS1: counts one DataForSEO failure. `http` is the HTTP status (0 = no answer); DataForSEO answers HTTP 200 for most errors, so a 2xx
 * is judged by `code` (the body status_code, stored as the status so the summary shows the real code). Only fixed names and numbers:
 * never a URL, a login, a password or a message.
 */
export function reportDfsFailure(operation: string, payer: Payer, http: number, code?: number): void {
  if (http < 200 || http >= 300) {
    reportProviderFailure({ provider: "dataforseo", operation, status: http, payer, kind: classifyStatus(http) });
    return;
  }
  const kind = typeof code === "number" ? classifyDfsCode(code) : null;
  if (kind) reportProviderFailure({ provider: "dataforseo", operation, status: code!, payer, kind });
}
