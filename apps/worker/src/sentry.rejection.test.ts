import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// OBS1: the worker has its own unhandledRejection handler (index.ts: logs and records). With Sentry on, the SDK's integration
// must not add a second handler, or the same rejection is reported twice.
const mod = fileURLToPath(new URL("./sentry.ts", import.meta.url));
const script = `
const { initSentry } = await import(${JSON.stringify(mod)});
const sent = [];
await initSentry("worker", { SENTRY_DSN: "https://k@glitchtip.invalid/1" }, {
  transport: () => ({ send: async (e) => (sent.push(e), {}), flush: async () => true }),
});
console.log("LISTENERS " + process.listeners("unhandledRejection").length);
process.on("unhandledRejection", () => console.log("OWN_HANDLER"));
Promise.reject(new Error("probe"));
setTimeout(() => { console.log("SDK_EVENTS " + sent.length); process.exit(0); }, 800);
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

describe("worker unhandled rejection", () => {
  it("with a DSN only the worker's own handler sees it, the SDK adds none", T, async () => {
    const r = await runScript({ ...process.env, SENTRY_DSN: "" });
    const why = `child ended with code=${r.code} signal=${r.signal} killed=${r.killed}; output: ${r.out}`;
    expect(r.killed, `timed out. ${why}`).toBe(false);
    expect(r.signal, why).toBeNull();
    expect(r.code, why).toBe(0);
    expect(r.out).toContain("LISTENERS 0");
    expect(r.out).toContain("OWN_HANDLER");
    expect(r.out).toContain("SDK_EVENTS 0");
  });
});
