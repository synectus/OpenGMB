/**
 * The route pattern an error report is tagged with (`/reviews/[id]`; the concrete URL travels separately, FX12), and who is signed in
 * (FX12, owner decision 2026-11-27). Pure and client-safe (imported by the browser bundle), so it imports nothing.
 */

/** Next's `routePath` (`/(app)/reviews/[id]/page`, `/api/v1/[...path]/route`) as the public pattern: route groups, parallel slots and the file name removed. */
export function routePattern(routePath: string | undefined): string | undefined {
  if (!routePath || !routePath.startsWith("/")) return undefined;
  const segs = routePath
    .split("/")
    .filter(Boolean)
    .filter((s) => !/^\(.*\)$/.test(s) && !s.startsWith("@"));
  if (segs.length && /^(page|route)$/.test(segs[segs.length - 1]!)) segs.pop();
  return `/${segs.join("/")}`;
}

/**
 * The browser's route pattern from the Next router: the pathname with each dynamic segment's value replaced by its
 * `[name]`. `params` is `useParams()`. A value that is not a param (it cannot be, the route is static) is kept as is.
 */
export function pathnameTemplate(pathname: string | null | undefined, params: Record<string, string | string[] | undefined> | null | undefined): string | undefined {
  if (!pathname || !pathname.startsWith("/")) return undefined;
  const segs = pathname.split("/").filter(Boolean);
  const entries = Object.entries(params ?? {}).filter((e): e is [string, string | string[]] => e[1] !== undefined);
  let i = 0;
  const out: string[] = [];
  while (i < segs.length) {
    const hit = entries.find(([, v]) => {
      const parts = (Array.isArray(v) ? v : [v]).map((x) => safeDecode(x));
      return parts.length > 0 && parts.every((p, k) => safeDecode(segs[i + k] ?? "") === p);
    });
    if (hit && (!Array.isArray(hit[1]) || hit[1].length > 0)) {
      const many = Array.isArray(hit[1]);
      out.push(many ? `[...${hit[0]}]` : `[${hit[0]}]`);
      i += many ? hit[1].length : 1;
    } else {
      out.push(segs[i]!);
      i++;
    }
  }
  return `/${out.join("/")}`;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

let current: string | undefined;
/** Set by <ErrorRouteTag/> on every navigation; read by the browser SDK's beforeSend. */
export function setBrowserRoute(route: string | undefined): void {
  current = route;
}
export function getBrowserRoute(): string | undefined {
  return current;
}

export type BrowserWho = { user?: { id?: string; email?: string }; org?: { id?: string; name?: string } };
let who: BrowserWho = {};
/** Set by <ErrorUserTag/> in the signed-in shell. */
export function setBrowserWho(next: BrowserWho): void {
  who = next;
}
/** The route, user and org for the browser SDK's beforeSend. */
export function getBrowserContext(): { route?: string } & BrowserWho {
  return { route: current, ...who };
}
