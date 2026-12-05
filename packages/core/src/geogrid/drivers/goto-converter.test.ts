import { describe, expect, it, vi } from "vitest";
import { DfsAccountError, DfsHttpError, DfsRetryableError } from "./errors";
import { createGotoBreaker, GOTO_CONVERTER_MAX_LINKS, gotoFailureLine, realPage, resolveGotoUrls, resolveWrappedResults } from "./goto-converter";
import type { RankedResult } from "./types";

const goto = (n: number) => `https://www.google.com/goto?url=CAES${n}`;
const item = (n: number, extra: Partial<RankedResult> = {}): RankedResult => ({
  kind: "organic", rank: n, rankAbsolute: n, title: `R${n}`, placeId: null, cid: null, rating: null, domain: null, url: null, wrapped: true, wrappedUrl: goto(n), ...extra,
});

describe("goto converter client (FX4)", () => {
  it("asks once with the links, at most 100, no duplicates; the rest are refused (not chunked)", async () => {
    const call = vi.fn(async () => ({ result: [] }));
    const urls = Array.from({ length: 130 }, (_, i) => goto(i));
    await resolveGotoUrls(call, [...urls, goto(0)]);
    expect(call).toHaveBeenCalledTimes(1);
    expect(GOTO_CONVERTER_MAX_LINKS).toBe(100);
    expect((call.mock.calls[0] as unknown as [string[]])[0]).toEqual(urls.slice(0, 100));
  });

  it("maps answers by the goto key, not by position; null, missing, non-http, Google and malformed entries are ignored", async () => {
    const call = async () => ({
      result: [
        { goto: goto(2), url: "https://two.example/page" }, // out of order on purpose
        { goto: goto(1), url: "https://www.One.example/a?srsltid=AfmBOo&x=1" },
        { goto: goto(3), url: null },
        { goto: goto(5), url: "javascript:alert(1)" },
        { goto: goto(6), url: "https://www.google.com/goto?url=again" },
        { goto: goto(7), url: "ftp://seven.example/x" },
        { goto: "https://not-asked.example", url: "https://x.example/" },
        { url: "https://noKey.example/" },
        null,
        "text",
      ],
    });
    const { pages, failure } = await resolveGotoUrls(call, [1, 2, 3, 4, 5, 6, 7].map(goto));
    expect(failure).toBeNull();
    expect([...pages.keys()].sort()).toEqual([goto(1), goto(2)].sort());
    expect(pages.get(goto(1))).toEqual({ url: "https://www.one.example/a?x=1", domain: "one.example" }); // srsltid removed, host lower case without www
    expect(pages.get(goto(2))).toEqual({ url: "https://two.example/page", domain: "two.example" });
  });

  it.each([
    ["timeout", Object.assign(new Error("t"), { name: "TimeoutError" })],
    ["http", new DfsHttpError(500)],
    ["http", new DfsRetryableError(50000, "busy")],
    ["account", new DfsAccountError(40200, "payment")],
    ["error", new Error("boom")],
  ] as const)("a %s failure resolves nothing and never throws", async (kind, err) => {
    const r = await resolveGotoUrls(async () => { throw err; }, [goto(1)]);
    expect(r).toMatchObject({ failure: kind });
    expect(r.pages.size).toBe(0);
  });

  it("a malformed answer resolves nothing", async () => {
    for (const result of [null, undefined, {}, "x", 5]) {
      const r = await resolveGotoUrls(async () => ({ result }), [goto(1)]);
      expect(r.failure).toBe("malformed");
      expect(r.pages.size).toBe(0);
    }
  });

  it("realPage: http(s) only, srsltid removed, never a Google page", () => {
    expect(realPage("https://a.example/p?srsltid=1")).toEqual({ url: "https://a.example/p", domain: "a.example" });
    expect(realPage("http://www.a.example/")).toEqual({ url: "http://www.a.example/", domain: "a.example" });
    for (const bad of ["", null, 5, "not a url", "mailto:a@b.example", "https://www.google.co.in/goto?url=x"]) expect(realPage(bad), String(bad)).toBeNull();
  });
});

describe("resolveWrappedResults", () => {
  it("resolved items get the real page; the domain is the breadcrumb host, or the page host when the breadcrumb gave none; others keep the FX3 result; wrappedUrl never survives", async () => {
    const results = [item(1, { domain: "guess.example" }), item(2, { domain: null }), item(3, { domain: "kept.example" }), { ...item(4), wrapped: undefined, wrappedUrl: undefined, domain: "plain.example", url: "https://plain.example/" } as RankedResult];
    const out = await resolveWrappedResults(results, async () => ({ result: [{ goto: goto(1), url: "https://real1.example/x?srsltid=z" }, { goto: goto(2), url: "https://real2.example/" }, { goto: goto(3), url: null }] }), "geogrid");
    expect(out.map((r) => [r.domain, r.url])).toEqual([["guess.example", "https://real1.example/x"], ["real2.example", "https://real2.example/"], ["kept.example", null], ["plain.example", "https://plain.example/"]]);
    expect(out.map((r) => [r.gotoAsked ?? false, r.gotoResolved ?? false])).toEqual([[true, true], [true, true], [true, false], [false, false]]);
    expect(out.every((r) => !("wrappedUrl" in r))).toBe(true);
  });

  it("no converter, no wrapped links, or a failure: results unchanged except wrappedUrl removed; one failure line, counts only", async () => {
    const results = [item(1, { domain: "guess.example" })];
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((m: unknown) => void logs.push(String(m)));
    try {
      const none = await resolveWrappedResults(results, undefined, "geogrid");
      const failed = await resolveWrappedResults(results, async () => { throw new DfsHttpError(500); }, "seo-runs");
      for (const out of [none, failed]) expect(out[0]).toMatchObject({ domain: "guess.example", url: null, wrapped: true });
      expect(failed[0]!.gotoResolved).toBeUndefined();
      expect(logs).toEqual([gotoFailureLine("seo-runs", "http", 1)]);
      expect(logs[0]).toBe("[seo-runs] goto_converter_failed kind=http asked=1");
    } finally {
      spy.mockRestore();
    }
  });

  it("a reported converter cost is surfaced in the log (the converter is documented as free)", async () => {
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((m: unknown) => void logs.push(String(m)));
    try {
      await resolveWrappedResults([item(1)], async () => ({ result: [], costUsd: 0.001 }), "geogrid");
    } finally {
      spy.mockRestore();
    }
    expect(logs).toContain("[geogrid] goto_converter_reported_cost cost_usd=0.001");
  });
});

describe("realPage rejects Google's own redirect and cache forms, but a real Google-owned site is a page (L1)", () => {
  it.each([
    "https://www.google.com/goto?url=x",
    "https://google.com/url?q=https://a.example",
    "https://www.google.co.in/search?q=x",
    "https://www.google.com/amp/s/a.example/x",
    "https://translate.google.com/translate?u=a",
    "https://translate.google.co.uk/x",
    "https://webcache.googleusercontent.com/search?q=cache:a.example",
    "https://a-example.cdn.ampproject.org/c/s/a.example/x",
    "https://google.com/",
    "https://www.google.com/maps/place/x",
    "https://www.google.com/travel/flights",
    "https://google.co.in/anything",
  ])("rejects %s", (u) => expect(realPage(u)).toBeNull());
  it.each(["https://support.google.com/a/answer/1", "https://maps.google.com/?q=x", "https://sites.google.com/view/x", "https://client.business.site/", "https://a.example/search", "https://a.example/url?q=1"])("accepts %s", (u) => expect(realPage(u)).not.toBeNull());
});

describe("the breadcrumb host stays the domain; the converter's host fills only a missing one (H1)", () => {
  const answer = (url: string) => async () => ({ result: [{ goto: goto(1), url }] });
  it("breadcrumb client.example, converter m.client.example: domain unchanged, page is the converter's", async () => {
    const [r] = await resolveWrappedResults([item(1, { domain: "client.example" })], answer("https://m.client.example/x"), "geogrid");
    expect(r).toMatchObject({ domain: "client.example", url: "https://m.client.example/x", gotoResolved: true });
  });
  it("a different converter host never changes the credited site (country redirect, AMP cache)", async () => {
    const [r] = await resolveWrappedResults([item(1, { domain: "client.example" })], answer("https://client.co.uk/x"), "geogrid");
    expect(r!.domain).toBe("client.example");
  });
  it("text breadcrumb (no domain): the converter's host is used", async () => {
    const [r] = await resolveWrappedResults([item(1, { domain: null })], answer("https://client.example/x"), "geogrid");
    expect(r).toMatchObject({ domain: "client.example", url: "https://client.example/x" });
  });
});

describe("circuit breaker (M1)", () => {
  const mk = () => { let t = 1_000_000; const b = createGotoBreaker(() => t); return { b, tick: (ms: number) => void (t += ms) }; };
  const fail = async () => { throw new DfsHttpError(500); };
  const ok = async () => ({ result: [] });
  const run = (b: ReturnType<typeof createGotoBreaker>, call: Parameters<typeof resolveWrappedResults>[1]) => resolveWrappedResults([item(1)], call, "geogrid", { breaker: b });

  it("opens after 3 failures in a row, skips while open (no transport call), half-opens after 15 minutes, closes on a success", async () => {
    const { b, tick } = mk();
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((m: unknown) => void logs.push(String(m)));
    try {
      const calls = vi.fn(fail);
      for (let i = 0; i < 3; i++) await run(b, calls);
      expect(calls).toHaveBeenCalledTimes(3);
      await run(b, calls); await run(b, calls);
      expect(calls).toHaveBeenCalledTimes(3); // open: skipped
      tick(14 * 60_000);
      await run(b, calls);
      expect(calls).toHaveBeenCalledTimes(3); // still open at 14 minutes
      tick(61_000);
      const good = vi.fn(ok);
      await run(b, good);
      expect(good).toHaveBeenCalledTimes(1); // half-open: one try
      await run(b, good);
      expect(good).toHaveBeenCalledTimes(2); // closed again
      expect(logs.filter((l) => l.includes("goto_converter_breaker"))).toEqual(["[geogrid] goto_converter_breaker state=open failures=3 minutes=15", "[geogrid] goto_converter_breaker state=closed"]);
    } finally {
      spy.mockRestore();
    }
  });
  it("account failures say nothing about the endpoint: three in a row leave it closed; three timeouts still open it", async () => {
    const { b } = mk();
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const acct = vi.fn(async () => { throw new DfsAccountError(40200, "Payment Required"); });
      for (let i = 0; i < 5; i++) await run(b, acct);
      expect(acct).toHaveBeenCalledTimes(5); // never skipped
      const slow = vi.fn(async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); });
      for (let i = 0; i < 3; i++) await run(b, slow);
      await run(b, slow);
      expect(slow).toHaveBeenCalledTimes(3); // open
    } finally {
      spy.mockRestore();
    }
  });
  it("a failed half-open try opens it again; a success between failures resets the count", async () => {
    const { b, tick } = mk();
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const f = vi.fn(fail);
      for (let i = 0; i < 3; i++) await run(b, f);
      tick(15 * 60_000 + 1);
      await run(b, f); // half-open try fails
      await run(b, f);
      expect(f).toHaveBeenCalledTimes(4); // open again
      const { b: b2 } = mk();
      const g = vi.fn(fail);
      await run(b2, g); await run(b2, g); await run(b2, ok); await run(b2, g); await run(b2, g);
      await run(b2, g); // third failure after the reset: opens only now
      await run(b2, g);
      expect(g).toHaveBeenCalledTimes(5);
    } finally {
      spy.mockRestore();
    }
  });
  it("the switch off: no transport call and the result is FX3's", async () => {
    const call = vi.fn(ok);
    const out = await resolveWrappedResults([item(1, { domain: "guess.example" })], call, "geogrid", { enabled: false });
    expect(call).not.toHaveBeenCalled();
    expect(out[0]).toMatchObject({ domain: "guess.example", url: null });
    expect(out[0]!.wrappedUrl).toBeUndefined();
  });
});
