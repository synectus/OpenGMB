"use client";

import { useEffect } from "react";
import { useParams, usePathname } from "next/navigation";
import { pathnameTemplate, setBrowserRoute, setBrowserWho } from "../lib/error-route";

/**
 * Tells the browser error tracker which route pattern the page is on (`/reviews/[id]`), built from the Next router's params
 * (the concrete URL comes from the SDK's own page context, FX12). Renders nothing, and does nothing in a build without a DSN.
 */
export function ErrorRouteTag() {
  const pathname = usePathname();
  const params = useParams();
  useEffect(() => {
    if (!process.env.NEXT_PUBLIC_SENTRY_DSN) return;
    setBrowserRoute(pathnameTemplate(pathname, params));
  }, [pathname, params]);
  return null;
}

/** FX12: tells the browser error tracker who is signed in and which organization they are in. Rendered by the signed-in layout. */
export function ErrorUserTag({ userId, email, orgId, orgName }: { userId: string; email?: string | null; orgId?: string; orgName?: string }) {
  useEffect(() => {
    if (!process.env.NEXT_PUBLIC_SENTRY_DSN) return;
    setBrowserWho({ user: { id: userId, ...(email ? { email } : {}) }, org: { id: orgId, name: orgName } });
  }, [userId, email, orgId, orgName]);
  return null;
}
