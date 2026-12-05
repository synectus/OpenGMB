import type { IncomingMessage } from "node:http";

/** FX12: the concrete request URL (path and query string, credentials are removed later by the one scrubber) and method of a request, for an error report. */
export function requestInfo(req: IncomingMessage): { url?: string; method?: string } {
  const h = (n: string) => {
    const v = req.headers[n];
    return Array.isArray(v) ? v[0] : v;
  };
  const host = h("x-forwarded-host") ?? h("host");
  const proto = h("x-forwarded-proto") ?? "https";
  const url = req.url ? (host ? `${proto}://${host}${req.url}` : req.url) : undefined;
  return { ...(url ? { url } : {}), ...(req.method ? { method: req.method } : {}) };
}
