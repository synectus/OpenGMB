import { describe, expect, it } from "vitest";
import { normalizeSiteDomain } from "./domain";

const accepted: [string, string][] = [
  ["https://www.Example.com/path?x=1", "example.com"],
  ["example.com:8080", "example.com"],
  ["http://user:pw@example.com", "example.com"],
  ["example.com.", "example.com"],
  ["www.sub.example.com", "sub.example.com"],
  ["sub.example.co.uk", "sub.example.co.uk"],
  ["münchen.de", "xn--mnchen-3ya.de"],
  // canary: a known-positive fixture website
  ["https://riverside.harbourlight.example", "riverside.harbourlight.example"],
];
const rejected: [string, string][] = [
  ["", "empty"],
  ["192.168.1.1", "ipv4"],
  ["http://10.0.0.1:80/", "ipv4 with port"],
  ["[::1]", "ipv6"],
  ["127.1", "short ipv4"],
  ["0x7f.1", "hex ipv4"],
  ["0177.0.0.1", "octal ipv4"],
  ["2130706433", "decimal ipv4"],
  ["corp.internal", "private suffix internal"],
  ["printer.local", "private suffix local"],
  ["metadata.google.internal", "metadata host"],
  ["nas.lan", "private suffix lan"],
  ["router.home.arpa", "private suffix home.arpa"],
  ["localhost", "localhost"],
  ["foo.localhost", "localhost subdomain"],
  ["intranet", "single label"],
  ["exa mple.com", "space"],
  ["-bad.com", "label starts with a dash"],
  [`${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.${"e".repeat(20)}.com`, "254+ characters"],
];

describe("normalizeSiteDomain", () => {
  it("accepts and normalises", () => {
    expect(accepted.length).toBeGreaterThan(0);
    for (const [input, want] of accepted) expect(normalizeSiteDomain(input), input).toEqual({ ok: true, domain: want });
    console.log(`accepted ${accepted.length}`);
  });
  it("rejects with a reason", () => {
    expect(rejected.length).toBeGreaterThan(0);
    for (const [input, why] of rejected) {
      const r = normalizeSiteDomain(input);
      expect(r.ok, why).toBe(false);
      if (!r.ok) expect(r.reason.length).toBeGreaterThan(0);
    }
    console.log(`rejected ${rejected.length}`);
  });
});
