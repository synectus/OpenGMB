import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// FX12: a failed query's message holds its bound values (`params: <token>`). A console.* call that prints a caught error's raw `.message`
// (or `String(e)` / `${e}`, which are its message plus more) puts them on stdout and in the log shipper, so every such call goes through
// sanitizeMessage, or logs the error object itself (which the db client's inspect hook redacts). This guard fails when a call does not.
// It parses each file with the TypeScript compiler, so a `;` inside a string, a multi-line call or a nested expression cannot hide a site.

const CONSOLE = new Set(["error", "warn", "log", "info", "debug"]);

/** The console calls in `source` that print a raw error message, and how many console calls it inspected. */
export function rawMessageLogs(source: string, fileName = "x.ts"): { sites: number; bad: string[] } {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, /\.(?:tsx|jsx)$/.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const caught = new Set<string>(["e", "err", "error", "inner", "cause"]);
  const collect = (n: ts.Node): void => {
    if (ts.isCatchClause(n) && n.variableDeclaration && ts.isIdentifier(n.variableDeclaration.name)) caught.add(n.variableDeclaration.name.text);
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "catch") {
      for (const a of n.arguments) if ((ts.isArrowFunction(a) || ts.isFunctionExpression(a)) && a.parameters[0] && ts.isIdentifier(a.parameters[0].name)) caught.add(a.parameters[0].name.text);
    }
    ts.forEachChild(n, collect);
  };
  collect(sf);

  let sites = 0;
  const bad: string[] = [];
  const isSanitize = (n: ts.Node) => ts.isCallExpression(n) && /\bsanitizeMessage$/.test(n.expression.getText());
  const inspect = (n: ts.Node, call: ts.CallExpression, sanitized: boolean): void => {
    const here = sanitized || isSanitize(n);
    if (!here) {
      if (ts.isPropertyAccessExpression(n) && n.name.text === "message") bad.push(call.getText().replace(/\s+/g, " ").slice(0, 120));
      if (ts.isCallExpression(n) && n.expression.getText() === "String" && n.arguments[0] && ts.isIdentifier(n.arguments[0]) && caught.has(n.arguments[0].text)) bad.push(call.getText().replace(/\s+/g, " ").slice(0, 120));
      if (ts.isTemplateSpan(n) && ts.isIdentifier(n.expression) && caught.has(n.expression.text)) bad.push(call.getText().replace(/\s+/g, " ").slice(0, 120));
    }
    ts.forEachChild(n, (c) => inspect(c, call, here));
  };
  const lines = source.split("\n");
  const excused = (n: ts.Node) => /console-message-ok:/.test(lines[sf.getLineAndCharacterOfPosition(n.getStart()).line - 1] ?? "");
  const walk = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.expression.getText() === "console" && CONSOLE.has(n.expression.name.text)) {
      sites++;
      if (!excused(n)) for (const a of n.arguments) inspect(a, n, false);
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return { sites, bad: [...new Set(bad)] };
}

describe("console calls never print a raw error message", () => {
  it("canary: the scan catches a raw message (one line, multi-line, with a ; in a string), String(e), a template of e, console.debug; and passes the safe forms", () => {
    expect(rawMessageLogs('console.error("x", e instanceof Error ? e.message : e);').bad).toHaveLength(1);
    expect(rawMessageLogs("console.warn(`failed ${\n  (e as Error).message}`);").bad).toHaveLength(1);
    expect(rawMessageLogs('console.error("a; b", e.message);').bad).toHaveLength(1);
    expect(rawMessageLogs('console.debug("x", e.message);').bad).toHaveLength(1);
    expect(rawMessageLogs("try { f(); } catch (err) { console.error(String(err)); }").bad).toHaveLength(1);
    expect(rawMessageLogs("try { f(); } catch (boom) { console.error(`failed: ${boom}`); }").bad).toHaveLength(1);
    expect(rawMessageLogs('console.error(sanitizeMessage(a.message), e.message);').bad).toHaveLength(1); // a sanitized argument does not excuse another one
    expect(rawMessageLogs('console.error("x", e instanceof Error ? sanitizeMessage(e.message) : e);').bad).toHaveLength(0);
    expect(rawMessageLogs('console.error("x", sanitizeMessage(String(e)));').bad).toHaveLength(0);
    expect(rawMessageLogs('console.error("x", e); console.log("y", total);').bad).toHaveLength(0);
    expect(rawMessageLogs('// console-message-ok: a command line tool\nconsole.error(e.message);').bad).toHaveLength(0); // an explicit, reasoned exception
  });

  it("no source file prints a raw error message (denominator printed)", () => {
    const root = new URL("../../../..", import.meta.url).pathname;
    const files = execFileSync("git", ["ls-files", "--", "apps", "packages", "oss", "scripts"], { encoding: "utf8", cwd: root, maxBuffer: 1 << 26 })
      .split("\n")
      .filter((f) => /\.(?:ts|tsx|mts|mjs|js)$/.test(f) && !/\.test\.|\.spec\.|\/e2e\/|\/_generated\/|\.d\.ts$/.test(f));
    let sites = 0;
    const offenders: string[] = [];
    for (const f of files) {
      const r = rawMessageLogs(readFileSync(`${root}${f}`, "utf8"), f);
      sites += r.sites;
      offenders.push(...r.bad.map((b) => `${f}: ${b}`));
    }
    console.log(`[FX12] ${files.length} files scanned, ${sites} console.* calls inspected, ${offenders.length} print a raw error message`);
    expect(files.length).toBeGreaterThan(500); // fail on zero
    expect(files.some((f) => f.startsWith("oss/")) && files.some((f) => f.startsWith("scripts/"))).toBe(true);
    expect(sites).toBeGreaterThan(200);
    expect(offenders).toEqual([]);
  });
});
