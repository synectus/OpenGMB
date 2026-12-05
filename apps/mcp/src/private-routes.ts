import type { IncomingMessage, ServerResponse } from "node:http";
import type { Db } from "@opengmb/db";
import type { McpLimiters } from "./rateLimit";

export type PrivateRouteDeps = { db: Db; limits: McpLimiters };

/** Community edition: no hosted-only MCP paths. Same names as the full module. */
export async function handlePrivateMcpRoute(_path: string, _req: IncomingMessage, _res: ServerResponse, _deps: PrivateRouteDeps): Promise<boolean> {
  return false;
}
