import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// FX16: test tooling never reads a repo .env (a developer's root .env may hold real keys). Tests get DATABASE_URL_TEST and throwaway
// secrets from the shell. The app's own runtime env loading and `db:migrate` are not test tooling and are not listed here.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const FILES = [
  "vitest.config.ts",
  "apps/web/playwright.config.ts",
  "apps/web/e2e/global-setup.ts",
  "apps/web/e2e-community/global-setup.ts",
  "scripts/gate.mjs",
  "apps/web/scripts/scale/run.ts",
  "packages/core/scripts/attention-plans.ts",
  "packages/core/scripts/worker-throughput.ts",
];

describe("test tooling reads no .env file", () => {
  it.each(FILES)("%s", (f) => {
    const src = readFileSync(path.join(root, f), "utf8");
    expect(src.length).toBeGreaterThan(100); // fails on an empty or wrong file
    expect(src).not.toMatch(/loadEnvFile|--env-file|dotenv|findEnvFile|parseEnv/);
  });
  it("the e2e servers never load the repo-root .env: next.config is told to skip it and the mcp server starts without the start script", () => {
    const read = (f: string) => readFileSync(path.join(root, f), "utf8");
    expect(read("apps/web/playwright.config.ts")).toMatch(/OPENGMB_NO_ROOT_ENV: "1"/);
    expect(read("apps/web/playwright.config.ts")).toMatch(/@opengmb\/mcp exec tsx src\/index\.ts/);
    expect(read("apps/web/playwright.config.ts")).not.toMatch(/@opengmb\/mcp start/);
    expect(read("apps/web/next.config.ts")).toMatch(/OPENGMB_NO_ROOT_ENV !== "1"\) loadEnvConfig/);
  });
  it("canary: the pattern catches the old lines", () => {
    const re = /loadEnvFile|--env-file|dotenv|findEnvFile|parseEnv/;
    expect(re.test('if (existsSync("../../.env")) process.loadEnvFile("../../.env");')).toBe(true);
    expect(re.test('["exec", "tsx", "--env-file-if-exists=../../.env", "src/index.ts"]')).toBe(true);
  });
});
