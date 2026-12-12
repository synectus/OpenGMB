import { defineConfig } from "vitest/config";

// FX16: no .env file is read (a developer's root .env may hold real keys). The shell supplies DATABASE_URL_TEST and the throwaway secrets.

export default defineConfig({
  // apps/web components import through its `@/` alias.
  resolve: { alias: { "@": new URL("./apps/web", import.meta.url).pathname } },
  test: {
    globalSetup: ["./vitest.global-setup.ts"],
    setupFiles: ["./vitest.setup.ts"],
    projects: [
      ...["packages/*", "apps/*"].map((g) => ({
        extends: true as const,
        test: { name: g, include: [`${g}/src/**/*.test.ts`] },
      })),
      // Repo tooling: scripts/gate.mjs helpers.
      { extends: true as const, test: { name: "scripts", include: ["scripts/**/*.test.ts"] } },
      // apps/web keeps its code in app/, components/ and lib/ (Next.js layout), not src/.
      {
        extends: true as const,
        test: {
          name: "apps/web",
          include: ["apps/web/lib/**/*.test.ts", "apps/web/scripts/**/*.test.ts"],
        },
      },
    ],
  },
});
