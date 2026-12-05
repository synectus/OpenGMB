import { afterEach, describe, expect, it, vi } from "vitest";

// OBS2: next.config.ts has no Sentry build plugin. Browser source maps are emitted only with a DSN, and the image build
// (deploy/selfhost/hide-sourcemaps.sh) moves them out of the public directory; the upload happens at container start.
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.doUnmock("@next/env");
});

type Loaded = { productionBrowserSourceMaps?: boolean; env?: Record<string, string>; experimental?: { clientTraceMetadata?: string[] }; webpack?: unknown; serverExternalPackages?: string[] };

async function load(env: Record<string, string>): Promise<Loaded> {
  for (const k of ["NEXT_PUBLIC_SENTRY_DSN", "SENTRY_AUTH_TOKEN", "SENTRY_ORG", "SENTRY_PROJECT", "SENTRY_URL", "SOURCE_COMMIT"]) vi.stubEnv(k, env[k] ?? "");
  vi.resetModules();
  // next.config calls loadEnvConfig(forceReload), which restores the environment as it was when @next/env was first loaded and would undo the stubs above.
  vi.doMock("@next/env", () => ({ loadEnvConfig: () => ({}) }));
  return (await import("../next.config")).default as unknown as Loaded;
}

describe("next.config with error tracking", () => {
  it("without a DSN no browser source maps are emitted and the plugin is absent", async () => {
    const c = await load({});
    expect(c.productionBrowserSourceMaps).toBe(false);
    expect(c.env?.NEXT_PUBLIC_SENTRY_DSN).toBe("");
    expect(c.experimental?.clientTraceMetadata).toBeUndefined();
    expect(c.serverExternalPackages ?? []).not.toContain("@sentry/server-runtime-injection");
  });

  it("with a DSN the maps are emitted (and later hidden by the image build) and the release is the commit", async () => {
    const c = await load({ NEXT_PUBLIC_SENTRY_DSN: "https://k@gt.example/1", SOURCE_COMMIT: "abc1234def" });
    expect(c.productionBrowserSourceMaps).toBe(true);
    expect(c.env?.NEXT_PUBLIC_SENTRY_RELEASE).toBe("abc1234def");
  });

  it("a build token no longer loads the Sentry plugin: nothing is uploaded at build", async () => {
    const c = await load({ NEXT_PUBLIC_SENTRY_DSN: "https://k@gt.example/1", SENTRY_AUTH_TOKEN: "t", SENTRY_ORG: "o", SENTRY_PROJECT: "p", SENTRY_URL: "https://glitchtip.invalid" });
    // the plugin used to add this (page-load trace meta tags); next-intl's own webpack hook is not evidence either way
    expect(c.experimental?.clientTraceMetadata).toBeUndefined();
    expect(c.serverExternalPackages ?? []).not.toContain("@sentry/server-runtime-injection");
    expect(JSON.stringify(Object.keys(c).sort())).toBe(JSON.stringify(Object.keys(await load({ NEXT_PUBLIC_SENTRY_DSN: "https://k@gt.example/1" })).sort()));
  });
});
