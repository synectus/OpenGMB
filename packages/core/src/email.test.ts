import { afterEach, describe, expect, it, vi } from "vitest";
import * as limitAlerts from "./limits/alerts";
import * as providerFailures from "./monitoring/provider-failures";
import { PLATFORM_EMAIL_BRAND, oneLine, renderBrandedEmail, resendSendEmail, type EmailBrand } from "./email";

const AGENCY: EmailBrand = { agencyName: "Northside Marketing", logoUrl: null, primaryColor: null };
const HOSTILE = `<img src=x onerror=alert(1)> "Q" & Co`;
const CTA = { label: "Open it", url: "https://app.example.test/x?a=1&b=2" };
const base = (brand: EmailBrand, extra: Record<string, unknown> = {}) =>
  renderBrandedEmail(brand, { heading: "Hello", paragraphs: ["First paragraph.", "Second paragraph."], cta: CTA, footer: ["You get this email because of a reason."], ...extra });

describe("renderBrandedEmail: document shape", () => {
  const { html } = base(PLATFORM_EMAIL_BRAND);
  it("is a complete document with the head the clients need", () => {
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).toContain('name="viewport"');
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    expect(html).toContain('<meta name="supported-color-schemes" content="light dark">');
    expect(html).toContain("<title>Hello</title>");
    expect(html).toContain("prefers-color-scheme: dark");
    expect(html).toContain("max-width:480px");
  });
  it("is built from presentation tables, 560 wide, with no remote fonts", () => {
    const tables = html.match(/<table /g) ?? [];
    const presentation = html.match(/<table role="presentation"/g) ?? [];
    expect(tables.length).toBeGreaterThanOrEqual(4);
    expect(presentation.length).toBe(tables.length);
    expect(html).toContain('width="560"');
    // Hybrid: a fluid inner table (a fixed width overflows a phone) and a fixed-width ghost table only Outlook's Word engine reads.
    expect(html).toContain('width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px"');
    expect(html.split("<!--[if mso]><table").length - 1).toBe(1);
    expect(html.split("<!--[if mso]></td></tr></table><![endif]-->").length - 1).toBe(1);
    // Nothing else in the layout has a fixed width over 300px outside the ghost table.
    const live = html.replace(/<!--\[if mso\]>.*?<!\[endif\]-->/g, "").replace(/<style>.*?<\/style>/, "");
    const wide = [...live.matchAll(/(?<![\w-])width[=:]"?(\d+)/g)].map((m) => Number(m[1])).filter((n) => n > 300);
    expect(wide).toEqual([]);
    expect(html).not.toMatch(/@import|fonts\.googleapis|<link /);
    expect(html).not.toContain("<div style=\"font-family:system-ui");
  });
  it("uses a padded table cell button with no VML", () => {
    expect(html).not.toMatch(/<v:|xmlns:v|v:roundrect/); // no VML; conditional comments are allowed
    expect(html).toMatch(/<td class="btn"[^>]*bgcolor="#c2410c"[^>]*padding:12px 22px/);
  });
});

describe("renderBrandedEmail: two kinds of brand", () => {
  it("shows the OpenGMB mark only for the platform brand", () => {
    const p = base(PLATFORM_EMAIL_BRAND).html;
    expect(p).toContain("by Synectus");
    expect(p).toContain("#f96535");
    expect(p).toContain("#c2410c");
    expect(p).toContain(">O</td>");
  });
  it("shows none of the OpenGMB look for an agency with no branding", () => {
    const a = base(AGENCY);
    for (const s of ["by Synectus", "#f96535", "#c2410c", "#ff8a5c", ">O</td>"]) expect(a.html, s).not.toContain(s);
    expect(a.text).not.toContain("Synectus");
    expect(a.html).toContain("Northside Marketing");
    expect(a.html).toContain('bgcolor="#1a1a1a"');
  });
  it("renders the agency colour on the button but never on the heading", () => {
    const { html } = base({ ...AGENCY, primaryColor: "#ffe600" });
    expect(html).toContain('bgcolor="#ffe600"');
    expect(html).not.toMatch(/<h1[^>]*#ffe600/);
  });
  it("ignores an invalid agency colour", () => {
    const { html } = base({ ...AGENCY, primaryColor: "red;background:url(x)" });
    expect(html).toContain('bgcolor="#1a1a1a"');
    expect(html).not.toContain("url(x)");
  });
  it("picks the button text colour by contrast", () => {
    const text = (c: string | null, brand: EmailBrand = AGENCY) => {
      const h = base({ ...brand, primaryColor: c }).html;
      return /<a href="https:\/\/app\.example\.test[^"]*"[^>]*style="[^"]*color:(#[0-9a-f]{6})/.exec(h)?.[1];
    };
    expect(text("#ffe600")).toBe("#1a1a1a");
    expect(text("#1a1a1a")).toBe("#ffffff");
    expect(text("#c2410c")).toBe("#ffffff");
    expect(text(null, PLATFORM_EMAIL_BRAND)).toBe("#ffffff");
  });
});

describe("renderBrandedEmail: logos", () => {
  const logo = (logoUrl: string | null) => base({ ...AGENCY, logoUrl }).html;
  it("renders https and cid logos at 40px height", () => {
    for (const u of ["https://cdn.example.test/l.png", "cid:agency-logo"]) {
      const h = logo(u);
      expect(h).toContain(`src="${u}"`);
      expect(h).toContain('height="40"');
      expect(h).toContain("width:auto;height:auto;max-width:200px;max-height:40px;display:block;border:0");
    }
  });
  it("does not render http or javascript logos", () => {
    for (const u of ["http://cdn.example.test/l.png", "javascript:alert(1)"]) {
      const h = logo(u);
      expect(h).not.toContain("<img");
      expect(h).not.toContain(u);
      expect(h).toContain("Northside Marketing");
    }
  });
});

describe("renderBrandedEmail: escaping and wrapping", () => {
  it("escapes hostile strings in every slot", () => {
    const { html, text } = renderBrandedEmail(
      { agencyName: HOSTILE, logoUrl: "https://x.example.test/a.png?q=\"><b>", primaryColor: null },
      {
        heading: HOSTILE,
        paragraphs: [HOSTILE],
        blocks: [{ list: [HOSTILE], label: HOSTILE }, { lines: [HOSTILE] }, { pre: HOSTILE }],
        cta: { label: HOSTILE, url: `https://e.example.test/?x="${HOSTILE}` },
        footer: [HOSTILE],
      },
    );
    expect(html).not.toContain("<img src=x");
    expect(html).not.toMatch(/<b>|onerror=alert\(1\)>/);
    expect(html.split("&lt;img src=x onerror=alert(1)&gt;").length - 1).toBeGreaterThanOrEqual(9);
    expect(text).toContain(HOSTILE);
  });
  it("wraps a long URL, a long token and a long name", () => {
    const long = "a".repeat(240);
    const { html } = renderBrandedEmail(AGENCY, { heading: "x".repeat(100), paragraphs: [long], cta: { label: "Go", url: `https://e.example.test/${long}` } });
    expect(html).toContain("word-break:break-all");
    expect((html.match(/overflow-wrap:anywhere;word-break:break-word/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });
});

describe("renderBrandedEmail: blocks, footer, text part", () => {
  const { html, text } = renderBrandedEmail(PLATFORM_EMAIL_BRAND, {
    heading: "Head",
    paragraphs: ["Body one."],
    blocks: [{ list: ["a", "b"], label: "Items:" }, { lines: ["line 1", "line 2"] }, { pre: "pre\ntext" }],
    cta: CTA,
    footer: ["Reason line."],
    legal: { html: '<p class="muted">Legal <a href="https://u.example.test">unsub</a></p>', text: "Legal unsub: https://u.example.test" },
  });
  it("renders lists, lines, pre and legal", () => {
    expect(html).toContain("<ul");
    expect(html.match(/<li /g)?.length).toBe(2);
    expect(html).toContain("white-space:pre-wrap");
    expect(html).toContain("Reason line.");
    expect(html).toContain('<a href="https://u.example.test">unsub</a>');
    expect(html).toContain("If the button does not work, open ");
  });
  it("carries every part into the text part", () => {
    for (const s of ["Head", "Body one.", "Items:", "- a", "line 2", "pre\ntext", `Open it: ${CTA.url}`, "Reason line.", "Legal unsub: https://u.example.test", "OpenGMB by Synectus"]) {
      expect(text, s).toContain(s);
    }
  });
  it("a links block renders each item as text and its http(s) link, escaped, and a bulleted line with the URL in the text part", () => {
    const r = renderBrandedEmail(PLATFORM_EMAIL_BRAND, {
      heading: "Head",
      paragraphs: [],
      blocks: [{ label: "Try:", links: [{ text: "A <b>thing</b>: it helps", url: "https://app.example.test/x?a=1&b=2" }, { text: "Bad link", url: "javascript:alert(1)" }] }],
    });
    expect(r.html).toContain("A &lt;b&gt;thing&lt;/b&gt;: it helps <a ");
    expect(r.html).toContain('href="https://app.example.test/x?a=1&amp;b=2"');
    expect(r.html).not.toContain("javascript:");
    expect(r.html.match(/<li /g)?.length).toBe(2);
    expect(r.text).toContain("Try:\n- A <b>thing</b>: it helps https://app.example.test/x?a=1&b=2\n- Bad link javascript:alert(1)");
  });
  it("ends platform mail with the sender line and the app link when BETTER_AUTH_URL is http(s)", () => {
    const prev = process.env.BETTER_AUTH_URL;
    try {
      process.env.BETTER_AUTH_URL = "https://app.example.test/";
      const r = base(PLATFORM_EMAIL_BRAND);
      expect(r.html).toContain('href="https://app.example.test"');
      expect(r.text.trimEnd().endsWith("OpenGMB by Synectus, https://app.example.test")).toBe(true);
      process.env.BETTER_AUTH_URL = "ftp://nope";
      expect(base(PLATFORM_EMAIL_BRAND).text.trimEnd().endsWith("OpenGMB by Synectus")).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.BETTER_AUTH_URL;
      else process.env.BETTER_AUTH_URL = prev;
    }
  });
  it("ends agency mail with the agency name", () => {
    expect(base(AGENCY).text.trimEnd().endsWith("Northside Marketing")).toBe(true);
  });
});

describe("canaries: a check that matches nothing must fail", () => {
  it("the contrast probe finds a colour in a known-positive fixture", () => {
    const h = base(AGENCY).html;
    expect(/<a href="https:\/\/app\.example\.test[^"]*"[^>]*style="[^"]*color:(#[0-9a-f]{6})/.exec(h)).not.toBeNull();
  });
  it("the table counter sees tables", () => {
    expect((base(AGENCY).html.match(/<table /g) ?? []).length).toBeGreaterThan(0);
  });
});

describe("pass 2 polish", () => {
  it("A1: the neutral button flips to a light fill in dark mode; a coloured button keeps its colour", () => {
    const neutral = base(AGENCY).html;
    expect(neutral).toContain(".btn{background:#f1f2f4 !important}");
    expect(neutral).toContain(".btn a{color:#1a1a1a !important}");
    const coloured = base({ ...AGENCY, primaryColor: "#0a7d3b" }).html;
    expect(coloured).not.toContain(".btn{background");
    expect(coloured).not.toContain(".btn a{color");
    expect(base(PLATFORM_EMAIL_BRAND).html).toContain(".btn{background:#f96535 !important}");
  });
  it("A2: a plain-text name header is left out when it equals the heading; a logo header stays", () => {
    const same = renderBrandedEmail(AGENCY, { heading: "Northside Marketing", paragraphs: ["x"] }).html;
    expect(same.split("Northside Marketing").length - 1).toBe(3); // title, h1, footer sender line
    expect(same).not.toContain("font:800 17px/22px");
    const differs = base(AGENCY).html;
    expect(differs).toContain("font:800 17px/22px");
    const logo = renderBrandedEmail({ ...AGENCY, logoUrl: "https://cdn.example.test/l.png" }, { heading: "Northside Marketing", paragraphs: ["x"] }).html;
    expect(logo).toContain("<img");
  });
  const withBase = (fn: () => void) => {
    const prev = process.env.BETTER_AUTH_URL;
    process.env.BETTER_AUTH_URL = "https://app.example.test";
    try {
      fn();
    } finally {
      if (prev === undefined) delete process.env.BETTER_AUTH_URL;
      else process.env.BETTER_AUTH_URL = prev;
    }
  };
  const A5 = () =>
    renderBrandedEmail(AGENCY, {
      heading: "H",
      paragraphs: [],
      blocks: [
        { lines: [`See https://app.example.test/a?x=1&y=2. Then ${HOSTILE} and javascript:alert(1) and https://evil.example.test/x`] },
        { pre: `Open (https://app.example.test/b) now <b>bold</b> http://plain.example.test/c\nsecond https://app.example.test/d` },
      ],
    });
  it("A5/7: only URLs on the app's own origin become links; the rest stays escaped text", () =>
    withBase(() => {
      const { html, text } = A5();
      expect(html).toMatch(/<a class="lnk" href="https:\/\/app\.example\.test\/a\?x=1&amp;y=2" style="[^"]*word-break:break-all">https:\/\/app\.example\.test\/a\?x=1&amp;y=2<\/a>\. Then /);
      expect(html).toContain('href="https://app.example.test/b"');
      expect(html).toContain('href="https://app.example.test/d"');
      expect(html.match(/<a class="lnk" href="http/g)?.length).toBe(3);
      expect(html).toContain("https://evil.example.test/x");
      expect(html).not.toContain('href="https://evil');
      expect(html).not.toContain('href="http://plain');
      expect(html).not.toContain("<img src=x");
      expect(html).not.toContain("<b>bold</b>");
      expect(html).not.toContain('href="javascript');
      expect(text).toContain("See https://app.example.test/a?x=1&y=2. Then");
    }));
  it("7: with no base URL nothing is linkified", () => {
    const prev = process.env.BETTER_AUTH_URL;
    delete process.env.BETTER_AUTH_URL;
    try {
      expect(A5().html).not.toContain('<a class="lnk" href="http');
    } finally {
      if (prev !== undefined) process.env.BETTER_AUTH_URL = prev;
    }
  });
  it("6: a pre block renders each source line apart, joined by br, and keeps pre-wrap", () => {
    const h = renderBrandedEmail(AGENCY, { heading: "H", paragraphs: [], blocks: [{ pre: "one\n<b>two</b>\n  three" }] }).html;
    expect(h).toContain("one<br>&lt;b&gt;two&lt;/b&gt;<br>  three");
    expect(h).toContain("white-space:pre-wrap");
  });
  it("8: a button only for an http(s) address; otherwise the text part alone", () => {
    for (const url of ["javascript:alert(1)", "not a url", "mailto:a@example.test"]) {
      const r = renderBrandedEmail(AGENCY, { heading: "H", paragraphs: [], cta: { label: "Go", url } });
      expect(r.html, url).not.toContain('class="btn"');
      expect(r.html, url).not.toContain("If the button does not work");
      expect(r.html, url).not.toContain(`href="${url}`);
      expect(r.text, url).toContain(`Go: ${url}`);
    }
    expect(base(AGENCY).html).toContain('class="btn"');
  });
  it("A6: the logo carries readable alt text styling and the ink class", () => {
    const h = base({ ...AGENCY, logoUrl: "https://cdn.example.test/l.png" }).html;
    expect(h).toMatch(/<td bgcolor="#ffffff" style="background:#ffffff;border-radius:8px;padding:6px 8px"><img src="[^"]+" alt="Northside Marketing" height="40" style="[^"]*font:600 15px\/20px Inter,[^"]*color:#1a1a1a/);
    expect(h).not.toMatch(/<img class=/); // the chip is light in dark mode too: no dark-mode class on the image or the chip
  });
  it("C: logo size sets width and height, scaled from the aspect ratio and capped at 200 wide", () => {
    const img = (logoSize: { width: number; height: number }) => base({ ...AGENCY, logoUrl: "cid:agency-logo", logoSize }).html.match(/<img [^>]*>/)![0];
    const a = img({ width: 240, height: 80 });
    expect(a).toContain('width="120" height="40"');
    const b = img({ width: 360, height: 40 });
    expect(b).toContain('width="200" height="22"');
    expect(b).toContain("height:22px");
    expect(img({ width: 80, height: 80 })).toContain('width="40" height="40"');
    expect(img({ width: 10000, height: 1 })).toContain('width="200" height="1"'); // never 0
    expect(base({ ...AGENCY, logoUrl: "https://cdn.example.test/wide.png" }).html).toContain('height="40" style="width:auto;height:auto;max-width:200px;max-height:40px');
  });
});

describe("review-request shape: the text part keeps the old order", () => {
  it("body, button, business name, then the legal text after a blank line", () => {
    const { text } = renderBrandedEmail(AGENCY, { heading: "Acme", paragraphs: ["Hi"], cta: CTA, legal: { html: "<p>L</p>", text: "Legal text." } });
    expect(text).toBe(["Acme", "", "Hi", "", `Open it: ${CTA.url}`, "", "Northside Marketing", "", "Legal text."].join("\n"));
  });
});

describe("oneLine (pass 5)", () => {
  it("cuts by code points: an emoji at the cut is never split", () => {
    const r = oneLine("a".repeat(79) + "\u{1F600}\u{1F600}", 80);
    expect(Array.from(r)).toHaveLength(80);
    expect(r.endsWith("\u{1F600}")).toBe(true);
    expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(r)).toBe(false); // no lone surrogate
  });
  it("removes bidi overrides, zero-width space and C1 controls", () => {
    expect(oneLine("Bright\u202Eline\u200bMedia\u0085x\u2066y\u2069")).toBe("Bright line Media x y");
  });
  it("keeps a 100 character name whole when asked for 100, and leaves real names alone", () => {
    const name = "N".repeat(100);
    expect(oneLine(name, 100)).toBe(name);
    for (const n of ["\u0936\u094D\u0930\u0940 \u0917\u0923\u0947\u0936 \u0907\u0902\u0921\u0938\u094D\u091F\u094D\u0930\u0940\u091C", "Caf\u00E9 Cr\u00E8me S\u00E3o Paulo", "Taco \u{1F32E} Town \u{1F600}"]) expect(oneLine(n, 100)).toBe(n);
  });
});

describe("linkify href (pass 5)", () => {
  it("the href is the normalised URL that passed the own-origin check", () => {
    const prev = process.env.BETTER_AUTH_URL;
    process.env.BETTER_AUTH_URL = "https://app.example.test";
    try {
      const { html } = renderBrandedEmail(AGENCY, { heading: "H", paragraphs: [], blocks: [{ lines: ["see https://app.example.test\\@evil.test/x now", "and https://evil.test/ x"] }] });
      // WHATWG parsing reads the backslash as a slash: the host is app.example.test, so it is linked, and the href is the parsed form.
      expect(html).toContain('href="https://app.example.test/@evil.test/x"');
      expect(html).toContain(">https://app.example.test\\@evil.test/x</a>");
      expect(html).not.toContain('href="https://evil.test');
    } finally {
      if (prev === undefined) delete process.env.BETTER_AUTH_URL;
      else process.env.BETTER_AUTH_URL = prev;
    }
  });
});

describe("oneLine", () => {
  it("squeezes whitespace and control characters and cuts", () => {
    expect(oneLine("a \n\t b\u0007c\u007fd")).toBe("a b c d");
    expect(oneLine("x".repeat(200), 10)).toBe("xxxxxxxxxx");
  });
});

describe("Resend failures are counted (OBS1)", () => {
  const providerSpy = vi.spyOn(providerFailures, "reportProviderFailure").mockImplementation(() => {});
  const limitSpy = vi.spyOn(limitAlerts, "reportLimitEvent").mockImplementation(() => {});
  afterEach(() => {
    vi.unstubAllGlobals();
    providerSpy.mockClear();
    limitSpy.mockClear();
  });
  const msg = { from: "a@x.test", to: "b@x.test", subject: "s", html: "h", text: "t", idempotencyKey: "k" };

  it("a 401 reports resend/send and keeps the email_failed limit event", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"message":"API key is invalid re_SECRET"}', { status: 401 })));
    await expect(resendSendEmail("re_test")(msg)).rejects.toThrow("Resend responded 401");
    expect(providerSpy).toHaveBeenCalledWith({ provider: "resend", operation: "send", status: 401, payer: "platform" });
    expect(limitSpy).toHaveBeenCalledWith("email_failed");
    expect(JSON.stringify(providerSpy.mock.calls)).not.toContain("SECRET");
  });

  it("no answer reports status 0; a 200 reports nothing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));
    await expect(resendSendEmail("re_test")(msg)).rejects.toThrow();
    expect(providerSpy).toHaveBeenCalledWith({ provider: "resend", operation: "send", status: 0, payer: "platform" });
    providerSpy.mockClear();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    await resendSendEmail("re_test")(msg);
    expect(providerSpy).not.toHaveBeenCalled();
  });
});

describe("Resend Reply-To", () => {
  afterEach(() => vi.unstubAllGlobals());
  const msg = { from: "a@x.test", to: "b@x.test", subject: "s", html: "h", text: "t", idempotencyKey: "k" };
  const bodyOf = async (m: Parameters<ReturnType<typeof resendSendEmail>>[0]) => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await resendSendEmail("re_test")(m);
    return JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body) as Record<string, unknown>;
  };
  it("replyTo is sent as Resend's reply_to, and is absent when not set", async () => {
    const withReply = await bodyOf({ ...msg, replyTo: "info@example.test" });
    expect(withReply.reply_to).toBe("info@example.test");
    expect(withReply).not.toHaveProperty("replyTo");
    expect(await bodyOf(msg)).not.toHaveProperty("reply_to");
  });
});
