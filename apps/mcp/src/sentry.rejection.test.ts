import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// OBS1: turning Sentry on must not change what an unhandled rejection does. mcp has no handler of its own, so Node's default
// applies (the process dies with exit code 1); the SDK's default mode only warns and would keep the process alive.
const mod = fileURLToPath(new URL("./sentry.ts", import.meta.url));
const script = `
const { initSentry } = await import(${JSON.stringify(mod)});
const sent = [];
await initSentry("mcp", process.env.WITH_DSN ? { SENTRY_DSN: "https://k@glitchtip.invalid/1" } : {}, {
  transport: () => ({ send: async (e) => (sent.push(e), {}), flush: async () => true }),
});
Promise.reject(new Error("probe"));
setTimeout(() => { console.log("STILL_ALIVE"); process.exit(0); }, 2500);
`;

type Run = { code: number | null; signal: string | null; killed: boolean; out: string };
/** Runs the script in a child process without blocking the test runner (a blocked runner is what made this test time out under load). */
function runScript(env: NodeJS.ProcessEnv): Promise<Run> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), env, encoding: "utf8", timeout: 45_000 },
      (err, stdout, stderr) =>
        resolve({
          code: err ? (typeof err.code === "number" ? err.code : null) : 0,
          signal: err?.signal ?? null,
          killed: err?.killed ?? false,
          out: `${stdout}${stderr}`,
        }),
    );
  });
}
const T = { timeout: 60_000 };

const run = (withDsn: boolean) => runScript({ ...process.env, ...(withDsn ? { WITH_DSN: "1" } : {}), SENTRY_DSN: "" });
const why = (r: Run) => `child ended with code=${r.code} signal=${r.signal} killed=${r.killed}; output: ${r.out}`;

describe("mcp unhandled rejection", () => {
  it("without a DSN the process dies (baseline)", T, async () => {
    const r = await run(false);
    expect(r.killed, `timed out. ${why(r)}`).toBe(false);
    expect(r.out).toContain("probe");
    expect(r.out).not.toContain("STILL_ALIVE");
    expect(r.code, why(r)).toBe(1);
  });
  it("with a DSN it dies the same way", T, async () => {
    const r = await run(true);
    expect(r.killed, `timed out. ${why(r)}`).toBe(false);
    expect(r.out).toContain("sentry=on");
    expect(r.out).not.toContain("STILL_ALIVE");
    expect(r.code, why(r)).toBe(1);
  });
});
