import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// OBS2: the two shell scripts that keep source maps out of the public directory and upload them at container start.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const hide = path.join(root, "deploy/selfhost/hide-sourcemaps.sh");
const upload = path.join(root, "deploy/selfhost/upload-sourcemaps.sh");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(path.join(tmpdir(), "obs2-"));
  dirs.push(d);
  return d;
}
function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
}
/** A stand-in glitchtip-cli on PATH that records its arguments and the token it saw. */
function fakeCli(bin: string, body: string): void {
  mkdirSync(bin, { recursive: true });
  const f = path.join(bin, "glitchtip-cli");
  writeFileSync(f, `#!/bin/sh\necho "$@" >> "$0.calls"\n${body}\n`);
  chmodSync(f, 0o755);
}
function env(bin: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  return { PATH: `${bin}:/usr/bin:/bin`, HOME: tmpdir(), ...extra } as unknown as NodeJS.ProcessEnv;
}

describe("hide-sourcemaps.sh", () => {
  function app(): string {
    const web = path.join(tmp(), "apps/web");
    mkdirSync(path.join(web, ".next/static/chunks"), { recursive: true });
    mkdirSync(path.join(web, ".next/static/media"), { recursive: true });
    writeFileSync(path.join(web, ".next/static/chunks/app-1.js"), "console.log(1)\n//# sourceMappingURL=app-1.js.map\n");
    writeFileSync(path.join(web, ".next/static/chunks/app-1.js.map"), "{}");
    writeFileSync(path.join(web, ".next/static/media/font.woff2"), "font");
    return web;
  }

  it("with a DSN: injects, copies scripts and maps to a private directory, leaves no .map in .next", () => {
    const web = app();
    const bin = path.join(tmp(), "bin");
    fakeCli(bin, "exit 0");
    const out = execFileSync("sh", [hide, web], { env: env(bin, { NEXT_PUBLIC_SENTRY_DSN: "https://k@gt.example/1" }), encoding: "utf8" });
    expect(readFileSync(path.join(bin, "glitchtip-cli.calls"), "utf8")).toBe(`sourcemaps inject ${web}/.next/static\n`);
    const kept = walk(path.join(web, ".next")).filter((f) => f.endsWith(".map"));
    expect(kept).toEqual([]);
    const priv = walk(path.join(web, ".sourcemaps/static")).map((f) => path.relative(path.join(web, ".sourcemaps/static"), f)).sort();
    expect(priv).toEqual(["chunks/app-1.js", "chunks/app-1.js.map"]);
    // the served script is still there, the font is not copied
    expect(existsSync(path.join(web, ".next/static/chunks/app-1.js"))).toBe(true);
    expect(out).toContain("1 files");
  });

  it("only maps under .next/static are touched: server maps stay", () => {
    const web = app();
    mkdirSync(path.join(web, ".next/server/chunks"), { recursive: true });
    writeFileSync(path.join(web, ".next/server/chunks/s.js.map"), "{}");
    const bin = path.join(tmp(), "bin");
    fakeCli(bin, "exit 0");
    execFileSync("sh", [hide, web], { env: env(bin, { NEXT_PUBLIC_SENTRY_DSN: "https://k@gt.example/1" }), encoding: "utf8" });
    expect(existsSync(path.join(web, ".next/server/chunks/s.js.map"))).toBe(true);
    expect(walk(path.join(web, ".next/static")).filter((f) => f.endsWith(".map"))).toEqual([]);
  });

  it("without a DSN: nothing is injected and nothing is touched", () => {
    const web = app();
    const bin = path.join(tmp(), "bin");
    fakeCli(bin, "exit 0");
    execFileSync("sh", [hide, web], { env: env(bin, {}), encoding: "utf8" });
    expect(existsSync(path.join(bin, "glitchtip-cli.calls"))).toBe(false);
    expect(existsSync(path.join(web, ".sourcemaps"))).toBe(false);
    expect(walk(path.join(web, ".next/static")).filter((f) => f.endsWith(".map"))).toHaveLength(1);
  });

  it("a placeholder CLI (download failed): no inject, maps are still moved out and nothing is lost", () => {
    const web = app();
    const bin = path.join(tmp(), "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "glitchtip-cli"), ""); // empty, not executable
    const out = execFileSync("sh", [hide, web], { env: env(bin, { NEXT_PUBLIC_SENTRY_DSN: "https://k@gt.example/1" }), encoding: "utf8" });
    expect(out).toContain("glitchtip-cli is not available");
    expect(walk(path.join(web, ".next/static")).filter((f) => f.endsWith(".map"))).toEqual([]);
    expect(walk(path.join(web, ".sourcemaps/static")).filter((f) => f.endsWith(".map"))).toHaveLength(1);
  });

  it("an injection failure still hides the maps", () => {
    const web = app();
    const bin = path.join(tmp(), "bin");
    fakeCli(bin, "echo boom >&2; exit 3");
    execFileSync("sh", [hide, web], { env: env(bin, { NEXT_PUBLIC_SENTRY_DSN: "https://k@gt.example/1" }), encoding: "utf8" });
    expect(walk(path.join(web, ".next")).filter((f) => f.endsWith(".map"))).toEqual([]);
    expect(walk(path.join(web, ".sourcemaps/static")).filter((f) => f.endsWith(".map"))).toHaveLength(1);
  });
});

describe("upload-sourcemaps.sh", () => {
  const TOKEN = "gt_tok_SECRET123";
  const full = { SENTRY_AUTH_TOKEN: TOKEN, SENTRY_URL: "https://glitchtip.example", SENTRY_ORG: "acme", SENTRY_PROJECT: "web", SOURCE_COMMIT: "abc1234def56" };
  function setup(body: string): { dir: string; bin: string } {
    const dir = path.join(tmp(), "maps");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "a.js.map"), "{}");
    writeFileSync(path.join(dir, "b.js.map"), "{}");
    const bin = path.join(tmp(), "bin");
    fakeCli(bin, body);
    return { dir, bin };
  }
  const run = (bin: string, dir: string, e: Record<string, string>) => spawnSync("sh", [upload], { env: env(bin, { SOURCEMAPS_DIR: dir, ...e }), encoding: "utf8" });

  it("uploads with the release and prints one line with the count", () => {
    const { dir, bin } = setup("exit 0");
    const r = run(bin, dir, full);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("[sentry] sourcemaps uploaded 2 files\n");
    expect(readFileSync(path.join(bin, "glitchtip-cli.calls"), "utf8")).toBe(`sourcemaps upload ${dir} --release abc1234def56\n`);
  });

  it("a failing upload is not fatal, prints one line, and never the token (even if the CLI echoes it)", () => {
    const { dir, bin } = setup(`echo "401 unauthorized for token $SENTRY_AUTH_TOKEN" >&2; exit 1`);
    const r = run(bin, dir, full);
    expect(r.status).toBe(0);
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
    expect(r.stdout).toContain("[sentry] sourcemaps upload failed: 401 unauthorized for token <token>");
    expect(r.stdout + r.stderr).not.toContain(TOKEN);
  });

  it("the token is redacted before the line is cut: a token that straddles character 200 is not left half visible", () => {
    const { dir, bin } = setup(`printf '%s' "${"x".repeat(190)} $SENTRY_AUTH_TOKEN tail" >&2; exit 1`);
    const r = run(bin, dir, full);
    expect(r.stdout).not.toContain("SECRET");
    expect(r.stdout).not.toContain("gt_tok");
    expect(r.stdout).toContain("<token>");
  });

  it("without the runtime settings it uploads nothing and says what is missing, naming no value", () => {
    const { dir, bin } = setup("exit 0");
    const r = run(bin, dir, { ...full, SENTRY_AUTH_TOKEN: "" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("set SENTRY_AUTH_TOKEN, SENTRY_URL, SENTRY_ORG, SENTRY_PROJECT and SOURCE_COMMIT");
    expect(existsSync(path.join(bin, "glitchtip-cli.calls"))).toBe(false);
  });

  it("an image without the private directory (no DSN at build) is silent", () => {
    const { bin } = setup("exit 0");
    const r = run(bin, path.join(tmp(), "none"), full);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });

  it("an empty non-executable placeholder CLI is treated as not installed", () => {
    const { dir, bin } = setup("exit 0");
    writeFileSync(path.join(bin, "glitchtip-cli"), "");
    chmodSync(path.join(bin, "glitchtip-cli"), 0o644);
    const r = run(bin, dir, full);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("[sentry] sourcemaps not uploaded: glitchtip-cli is not installed\n");
    const empty = path.join(bin, "glitchtip-cli");
    chmodSync(empty, 0o755); // executable but empty
    expect(run(bin, dir, full).stdout).toContain("not installed");
  });

  it("a missing CLI is reported, not fatal", () => {
    const { dir } = setup("exit 0");
    const r = spawnSync("sh", [upload], { env: { PATH: "/usr/bin:/bin", SOURCEMAPS_DIR: dir, ...full } as unknown as NodeJS.ProcessEnv, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("glitchtip-cli is not installed");
  });
});

describe("Dockerfile and start.sh", () => {
  const docker = readFileSync(path.join(root, "deploy/selfhost/Dockerfile"), "utf8");
  it("pins the CLI by version and checksum, hides the maps at build, and passes no token to the build", () => {
    expect(docker).toContain("v1.0.0");
    expect(docker.match(/[0-9a-f]{64}/g)).toHaveLength(2);
    expect(docker).toContain("sha256sum -c");
    // a failed download is a warning plus an empty non-executable placeholder; chmod +x only after the checksum passed
    expect(docker).toContain("WARNING: glitchtip-cli download or checksum failed, source maps will not upload");
    expect(docker.indexOf("sha256sum -c")).toBeLessThan(docker.indexOf("chmod +x /tmp/glitchtip-cli.dl"));
    expect(docker).not.toContain("deletes every .map");
    // no DSN, no download: the download is behind an empty-DSN early exit that leaves a placeholder
    expect(docker).toMatch(/if \[ -z "\$NEXT_PUBLIC_SENTRY_DSN" \]; then : > \/glitchtip-cli; exit 0; fi/);
    const run = docker.slice(docker.indexOf("FROM node:22-slim AS glitchtip-cli"), docker.indexOf("FROM node:22-slim AS build"));
    expect(run.indexOf("exit 0; fi")).toBeGreaterThan(0);
    expect(run.indexOf("exit 0; fi")).toBeLessThan(run.indexOf("apt-get install"));
    expect(run.indexOf("exit 0; fi")).toBeLessThan(run.indexOf('curl -fsSL "https://gitlab.com'));
    expect(docker).toContain("hide-sourcemaps.sh apps/web");
    expect(docker).not.toMatch(/--mount=type=secret/);
  });
  it("start.sh uploads in the background before web starts", () => {
    const start = readFileSync(path.join(root, "deploy/selfhost/start.sh"), "utf8");
    expect(start).toContain("sh deploy/selfhost/upload-sourcemaps.sh &");
    expect(start.indexOf("upload-sourcemaps.sh")).toBeLessThan(start.indexOf("exec pnpm --filter @opengmb/web start"));
  });
});
