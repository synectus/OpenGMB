import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvConfig } from "@next/env";
import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";
import { SECURITY_HEADERS } from "./lib/security-headers";
import { RETIRED_PAGE_REDIRECTS } from "./lib/site-edition";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// forceReload: Next has already loaded apps/web/.env* and caches that result, so a plain call is a no-op.
// FX16: the e2e servers set OPENGMB_NO_ROOT_ENV=1 so a developer's root .env (which may hold real keys) never reaches a test run.
if (process.env.OPENGMB_NO_ROOT_ENV !== "1") loadEnvConfig(repoRoot, process.env.NODE_ENV === "development", console, true);

const nextConfig: NextConfig = {
  // OBS1: always defined at build ("" when unset), so without a DSN the browser Sentry code is removed from the bundle, not just skipped.
  // OBS2: the release the browser reports is the commit the image was built from; the start script uploads the maps under the same name.
  env: { NEXT_PUBLIC_SENTRY_DSN: process.env.NEXT_PUBLIC_SENTRY_DSN ?? "", NEXT_PUBLIC_SENTRY_RELEASE: process.env.SOURCE_COMMIT ?? "" },
  // OBS2: browser source maps only when error tracking is on. They are emitted into .next/static, which is public, so the image build
  // (deploy/selfhost/hide-sourcemaps.sh) moves them to a private directory before the image is made.
  productionBrowserSourceMaps: Boolean(process.env.NEXT_PUBLIC_SENTRY_DSN),
  transpilePackages: ["@opengmb/core", "@opengmb/db"],
  // Dev server only: lets e2e/custom-domain.spec.ts load /_next assets through a mapped agency hostname. No effect in production.
  allowedDevOrigins: ["portal.e2e.test"],
  async redirects() {
    return RETIRED_PAGE_REDIRECTS;
  },
  async headers() {
    return [
      { source: "/:path*", headers: SECURITY_HEADERS },
      // FB2: an admin-only feedback screenshot may run nothing and be framed nowhere. Listed after /:path*, so its policy replaces that rule's
      // for this one path (the route sets the same value itself; the static rule would otherwise win over it).
      { source: "/admin/feedback/:id/screenshot", headers: [{ key: "Content-Security-Policy", value: "default-src 'none'; sandbox; frame-ancestors 'none'" }] },
      // The widget script is loaded by other people's sites, including ones that isolate their pages
      // (Cross-Origin-Embedder-Policy), which refuse a cross-origin file unless it opts in like this.
      { source: "/widget.js", headers: [{ key: "Cross-Origin-Resource-Policy", value: "cross-origin" }] },
    ];
  },
};

const withNextIntl = createNextIntlPlugin("./i18n/request.ts");

// OBS2: there is no build plugin any more. Source maps are uploaded when the container starts (deploy/selfhost/upload-sourcemaps.sh),
// so no token is needed at build and a GlitchTip outage cannot affect a deploy.
export default withNextIntl(nextConfig);
