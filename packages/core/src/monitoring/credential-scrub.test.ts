import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MAX_MESSAGE_CHARS, hostOnlyUrl, isSecretKey, scrubCredentials, scrubDeep, scrubMessage, scrubUrl } from "./credential-scrub";

// FX12 (owner decision, 2026-11-27): the ONLY thing removed from an error report is a credential. Everything else must arrive unchanged.

// Credential-shaped fixtures are built at run time so this file never holds a literal key or URL password (the community export scan flags those shapes).
const GH_TOKEN = ["ghp", "_", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].join("");
const PG_URL = ["postgres://syngmb:", "hunter2secret", "@db.internal:5432/app"].join("");

describe("kept unchanged (canaries: customer data is debugging data)", () => {
  const keep = [
    "Could not reply to review from jane.roe@example.com: \"Terrible root canal, Dr Smith was rude\"",
    "location 3f2b8c1e-5a4d-4c6e-9b1a-0d2e7f8a9b10 not found in workspace 11111111-2222-3333-4444-555555555555",
    "GET https://acme-dental.example.com/locations/abc?tab=reviews&page=2 failed with 502",
    "Keyword \"emergency dentist for Jane Roe\" failed for pat@example.com",
    "tokens: 500 remaining; sessions: 3",
    "code: CONFLICT status 409",
    "created at 1732700000000 for order 123456789",
  ];
  for (const s of keep) it(`message unchanged: ${s.slice(0, 40)}`, () => expect(scrubCredentials(s)).toBe(s));
  it("an object with customer fields is unchanged", () => {
    const v = { email: "pat@example.com", review: "I had a terrible root canal", locationId: "3f2b8c1e-5a4d-4c6e-9b1a-0d2e7f8a9b10", url: "https://x.test/p?tab=a", tokens: 5, code: "CONFLICT" };
    expect(scrubDeep(v)).toEqual(v);
  });
});

describe("removed (credentials)", () => {
  const gone: [string, string][] = [
    ["Bearer token", "failed with Authorization: Bearer abc.DEF-123_xyz~+/="],
    ["Google ya29 token", "refresh gave ya29.A0ARrdaM-abc_DEF123"],
    ["sk- key", "key sk-proj-ABCDEFGHIJKLMNOPQRSTUV was rejected"],
    ["GitHub token", `clone with ${GH_TOKEN} failed`],
    ["JWT", "bad jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk"],
    ["postgres password", `connect ${PG_URL} failed`],
    ["key=value password", "login failed password=hunter2secret user=pat"],
    ["json password", 'body {"password":"hunter2secret","email":"a@b.co"}'],
    ["access_token in url", "GET https://api.example.com/x?access_token=hunter2secret&page=2"],
    ["card number", "charge failed for card 4111 1111 1111 1111 exp 12/30"],
    ["card number plain", "card 4111111111111111 declined"],
  ];
  for (const [name, s] of gone) {
    it(name, () => {
      const out = scrubCredentials(s);
      for (const secret of ["abc.DEF-123", "ya29.A0", "sk-proj", "ghp_ABC", "dBjftJeZ", "hunter2secret", "4111"]) expect(out).not.toContain(secret);
      expect(out).toContain("<redacted>".slice(0, 1)); // something marks the removal
    });
  }
  it("keeps the host, database and user of a connection string, drops the password", () => {
    expect(scrubCredentials(PG_URL)).toBe("postgres://syngmb:<redacted>@db.internal:5432/app");
  });
  it("the rest of a message around a removed credential survives", () => {
    expect(scrubCredentials("user pat@example.com sent Bearer abc123 to /reviews/42")).toBe("user pat@example.com sent Bearer <redacted> to /reviews/42");
  });
  it("a 13-19 digit run that fails Luhn, or is not a card prefix, is kept", () => {
    expect(scrubCredentials("order 4111111111111112")).toBe("order 4111111111111112");
    expect(scrubCredentials("at 1732700000000")).toBe("at 1732700000000");
  });
  it("real card test numbers of every network are removed", () => {
    for (const n of ["4111111111111111", "5555555555554444", "2223003122003222", "378282246310005", "6011111111111117", "3530111333300000", "30569309025904", "6200000000000005"]) {
      expect(scrubCredentials(`card ${n} declined`), n).toBe("card <card> declined");
    }
  });
  it("canary: a 19-digit Luhn-valid Google id that is not on a card network is kept", () => {
    expect(scrubCredentials("location 1234567890123456789 not found")).toBe("location 1234567890123456789 not found"); // Luhn fails
    expect(scrubCredentials("location 9234567890123456786 gone")).toBe("location 9234567890123456786 gone"); // Luhn passes, no card prefix
  });
  it("a Cookie header in text loses every cookie, not only the first; redis://:pw@host loses its password", () => {
    expect(scrubCredentials("req Cookie: a=1; b=2; sid=xyz\nnext line")).toBe("req Cookie: <redacted>\nnext line");
    expect(scrubCredentials("redis://:pw123@cache:6379/0")).toBe("redis://:<redacted>@cache:6379/0");
  });
  it("a paging cursor is not a credential", () => {
    expect(scrubCredentials("next pageToken=CAESBwj abc")).toBe("next pageToken=CAESBwj abc");
    expect(scrubDeep({ pageToken: "CAE", nextPageToken: "CAF", token: "t" })).toEqual({ pageToken: "CAE", nextPageToken: "CAF", token: "<redacted>" });
  });
  it("card numbers with dashes are removed", () => {
    expect(scrubCredentials("4111-1111-1111-1111")).not.toContain("4111");
  });
});

describe("scrubUrl", () => {
  it("keeps path and ordinary query, drops credential params, userinfo password and the OAuth code", () => {
    expect(scrubUrl("https://app.example.com/reviews/3f2b8c1e?tab=a&token=hunter2secret&api_key=k1&signature=s1")).toBe(
      "https://app.example.com/reviews/3f2b8c1e?tab=a&token=<redacted>&api_key=<redacted>&signature=<redacted>",
    );
    expect(scrubUrl("https://u:pw123@h.example.com/x")).toBe("https://u:<redacted>@h.example.com/x");
    const cb = scrubUrl("https://app.example.com/api/auth/callback/google?code=4%2F0AbCdEf&state=xyz&scope=email");
    expect(cb).not.toContain("0AbCdEf");
    expect(cb).toContain("scope=email");
  });
  it("code is kept outside an OAuth callback", () => {
    expect(scrubUrl("https://x.test/p?code=CONFLICT")).toBe("https://x.test/p?code=CONFLICT");
  });
  it("a fragment access token is dropped", () => {
    expect(scrubUrl("https://x.test/p#access_token=hunter2secret&x=1")).not.toContain("hunter2secret");
  });
  it("urls inside a message are scrubbed too", () => {
    expect(scrubCredentials("fetch https://x.test/p?refresh_token=hunter2secret&a=1 failed")).not.toContain("hunter2secret");
  });
});

describe("scrubDeep", () => {
  it("removes credential keys anywhere: headers, nested objects, arrays, camelCase", () => {
    const out = JSON.stringify(
      scrubDeep({
        headers: { Authorization: "Bearer x1", Cookie: "session=abc", "Set-Cookie": "a=b", "x-api-key": "k", Accept: "json" },
        a: { b: [{ password: "p1", clientSecret: "s1", accessToken: "t1", refresh_token: "r1", signature: "g1", privateKey: "pk", ENCRYPTION_KEY: "ek", sessionToken: "st" }] },
        keep: { email: "a@b.co", name: "Dr Smith" },
      }),
    );
    expect(out).not.toMatch(/Bearer x1|session=abc|"p1"|"s1"|"t1"|"r1"|"g1"|"pk"|"ek"|"st"/);
    expect(out).toContain("a@b.co");
    expect(out).toContain("Dr Smith");
    expect(out).toContain("json");
  });
  it("code is removed next to state (an OAuth callback body) and kept alone", () => {
    expect(JSON.stringify(scrubDeep({ code: "4/0AbCd", state: "s" }))).not.toContain("0AbCd");
    expect(scrubDeep({ code: "CONFLICT" })).toEqual({ code: "CONFLICT" });
  });
  it("scrubs string values by shape and survives cycles and huge input", () => {
    const o: Record<string, unknown> = { msg: "Bearer abc123def" };
    o.self = o;
    const out = scrubDeep(o) as Record<string, unknown>;
    expect(out.msg).toBe("Bearer <redacted>");
    expect(() => JSON.stringify(out)).not.toThrow();
  });
  it("does not touch Date, null, numbers", () => {
    expect(scrubDeep({ n: 1, z: null, ok: true })).toEqual({ n: 1, z: null, ok: true });
  });
});

describe("scrubMessage", () => {
  it("caps at MAX_MESSAGE_CHARS and the cap is useful", () => {
    expect(MAX_MESSAGE_CHARS).toBe(4000);
    expect(scrubMessage("a ".repeat(5000)).length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(scrubMessage("x".repeat(3000))).toHaveLength(3000);
  });
});

describe("FX12 review 3", () => {
  it("any value under a secret key is removed, numbers too; a boolean is not a credential", () => {
    expect(scrubDeep({ otp: 123456, password: 87654321, pin: 1234, hasPassword: true, empty: null })).toEqual({ otp: "<redacted>", password: "<redacted>", pin: 1234, hasPassword: true, empty: null });
  });
  it("a Postgres failing row and a rejected literal are not kept", () => {
    expect(scrubCredentials("Failing row contains (1, tok-SECRET, enc:v1:CIPHER).")).toBe("Failing row contains <redacted>");
    expect(scrubCredentials('invalid input syntax for type uuid: "tok-SECRET"')).toBe('invalid input syntax for type uuid: "<redacted>"');
  });
  it("Postgres echoes of a rejected value are removed from stored messages: enum, timestamp range, array literal, json token", () => {
    for (const m of [
      'invalid input value for enum review_status: "tok-SECRET"',
      'date/time field value out of range: "tok-SECRET"',
      'malformed array literal: "tok-SECRET"',
      'invalid input syntax for type timestamp with time zone: "tok-SECRET"',
      'Token "tok-SECRET" is invalid.',
    ]) expect(scrubCredentials(m), m).not.toContain("tok-SECRET");
    expect(scrubCredentials('relation "reviews" does not exist')).toBe('relation "reviews" does not exist');
  });
  it("a Key detail value holding a closing parenthesis leaves no tail", () => {
    const out = scrubCredentials("Key (invite_token)=(ab)PRIVATEtail123) already exists.");
    expect(out).toBe("Key (invite_token)=(<redacted>) already exists.");
  });
});

describe("module shape", () => {
  it("imports nothing but its own token-shape list, which imports nothing (the browser bundle uses it)", () => {
    const src = readFileSync(new URL("./credential-scrub.ts", import.meta.url), "utf8");
    expect(src.match(/^import .*$/gm)).toEqual(['import { PRIVATE_TOKEN_SHAPES } from "./credential-scrub-private";']);
    const seam = readFileSync(new URL("./credential-scrub-private.ts", import.meta.url), "utf8");
    expect(seam.match(/^\s*import /gm)).toBeNull();
  });
});

describe("FX12 review fixes", () => {
  const fast = (name: string, text: string) =>
    it(`${name}: 1 MB scrubs in under 50 ms`, () => {
      const t0 = performance.now();
      scrubCredentials(text);
      scrubMessage(text);
      scrubDeep({ a: text, nested: [text] });
      scrubUrl(text);
      expect(performance.now() - t0).toBeLessThan(50);
    });
  fast("a-a-a-", "a-".repeat(500_000));
  fast("a.b-", "a.b-".repeat(250_000));
  fast("keywords", "token ".repeat(170_000));
  fast("quotes", 'password="'.repeat(100_000));
  fast("slashes", "http://".repeat(140_000));
  it("many long strings spread over a big tree are bounded in total work (reviewer probe p1)", () => {
    const nested = Array.from({ length: 500 }, () => Array.from({ length: 500 }, () => "password=".repeat(10000)));
    const t0 = performance.now();
    scrubDeep(nested);
    expect(performance.now() - t0).toBeLessThan(150);
  });
  it("a wide and deep object is bounded in total work", () => {
    let o: unknown = "x";
    for (let i = 0; i < 4; i++) o = Array.from({ length: 500 }, () => o);
    const t0 = performance.now();
    scrubDeep(o);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  it("a secret value next to the name of a secret setting is removed (integrations.set shape)", () => {
    const out = JSON.stringify(scrubDeep({ key: "RESEND_API_KEY", value: "re_SECRETVALUE123456" }));
    expect(out).not.toContain("SECRETVALUE");
    expect(out).toContain("RESEND_API_KEY");
    expect(scrubDeep({ key: "timezone", value: "Asia/Kolkata" })).toEqual({ key: "timezone", value: "Asia/Kolkata" });
  });

  it("tokens in public route paths are removed: /invite, /r, /e, /m, in absolute urls, relative paths and text", () => {
    for (const route of ["invite", "r", "e", "m"]) {
      expect(scrubUrl(`https://app.example.com/${route}/AbCdEf0123456789xyz?tab=a`), route).toBe(`https://app.example.com/${route}/<token>?tab=a`);
      expect(scrubUrl(`/${route}/AbCdEf0123456789xyz`), route).toBe(`/${route}/<token>`);
      expect(scrubCredentials(`GET /${route}/AbCdEf0123456789xyz failed`), route).toBe(`GET /${route}/<token> failed`);
      expect(scrubCredentials(`see https://app.example.com/${route}/AbCdEf0123456789xyz`), route).not.toContain("AbCdEf");
    }
    expect(scrubUrl("/invite/[token]")).toBe("/invite/[token]"); // a route pattern is kept
    expect(scrubUrl("https://app.example.com/reviews/3f2b")).toBe("https://app.example.com/reviews/3f2b");
  });

  it("scrubDeep survives an Invalid Date", () => {
    expect(scrubDeep({ d: new Date("nope") })).toEqual({ d: "Invalid Date" });
  });

  it("more key names: secretKey, accessKey, signingKey, codeVerifier, otp, backupCode, totpCode, passphrase and their snake variants", () => {
    for (const k of ["secretKey", "secret_key", "accessKey", "access_key", "signingKey", "signing_key", "codeVerifier", "code_verifier", "otp", "backupCode", "backup_codes", "totpCode", "totp_code", "passphrase"]) {
      expect(isSecretKey(k), k).toBe(true);
      expect(JSON.stringify(scrubDeep({ [k]: "VALUE123456" })), k).not.toContain("VALUE123456");
    }
  });
  it("free-text code=...&code_verifier=... pairs are removed; code alone is kept", () => {
    const t = scrubCredentials("exchange code=4%2F0AbCdEf&code_verifier=VERIFIERxyz&state=s1 failed");
    expect(t).not.toMatch(/0AbCdEf|VERIFIERxyz/);
    expect(scrubCredentials("code=CONFLICT in action")).toBe("code=CONFLICT in action");
    expect(scrubCredentials("otp=123456 sent")).not.toContain("123456");
  });
  it("an escaped quote inside a quoted secret does not leave a tail", () => {
    const out = scrubCredentials('{"password":"ab\\"cdefgh","email":"a@b.co"}');
    expect(out).not.toMatch(/cdefgh|ab\\"/);
    expect(out).toContain("a@b.co");
  });
  it("our own API token format: sgmb_", () => {
    expect(scrubCredentials("sgmb_AbCdEfGhIjKlMnOpQrSt gone")).toBe("<redacted> gone");
  });
});

describe("FX12 second review", () => {
  const TOK = "a3f9c2e1b7d84f6a9c0e2b4d6f8a1c3e5b7d9f0a2c4e6b8d";

  it("a drizzle `Failed query ... params:` message keeps the SQL and drops every bound value (/r/ link token, /m/ post image token, session token)", async () => {
    const { DrizzleQueryError } = await import("drizzle-orm/errors");
    const cases = [
      ['select "id" from "review_request_recipients" where "review_request_recipients"."link_token" = $1', [TOK]],
      ['select "id" from "post_images" where "post_images"."token" = $1 and "org_id" = $2', [TOK, "11111111-2222-4333-8444-555555555555"]],
      ['select * from "sessions" where "sessions"."token" = $1', [TOK]],
    ] as const;
    for (const [query, params] of cases) {
      const err = new DrizzleQueryError(query, [...params], new Error("canceling statement due to statement timeout"));
      const out = scrubMessage(err.message);
      expect(out, query).not.toContain(TOK);
      expect(out, query).toContain(query);
      expect(out).toContain("params: <redacted>");
    }
  });
  it("postgres `Key (link_token)=(...)` detail drops the value; a non-secret column keeps it", () => {
    expect(scrubCredentials("Key (link_token)=(abc123def456) already exists.")).toBe("Key (link_token)=(<redacted>) already exists.");
    expect(scrubCredentials("Key (email)=(a@b.co) already exists.")).toBe("Key (email)=(a@b.co) already exists.");
  });

  it("a quoted secret that crosses the 4512-character cut is still removed (reviewer probe p4)", () => {
    const SECRET = "PRIVATEpart0123456789abcdefXYZ";
    for (const shift of [0, 20, 40]) {
      const pad = ("Bearer " + "x".repeat(400) + " ").repeat(11);
      const s = pad.slice(shift) + `"client_secret":"${SECRET}"`;
      expect(scrubMessage(s), `shift ${shift}`).not.toContain("PRIVATEpart");
    }
  });
  it("an unquoted secret value may hold spaces; it ends at the line, a comma or an ampersand", () => {
    expect(scrubCredentials("password: hunter two three\nnext")).toBe("password: <redacted>\nnext");
    expect(scrubCredentials("password=abc&x=1")).toBe("password=<redacted>&x=1");
  });

  it("webhook capability URLs lose their path and token, keeping the host: Discord, Slack, Zapier, Make, Teams, Power Automate, Google Chat", () => {
    const urls: [string, string][] = [
      ["https://discord.com/api/webhooks/1234567890/AbCdSecretPart_xyz", "https://discord.com/<redacted>"],
      ["https://hooks.slack.com/services/T000/B000/XXXXsecretXXXX", "https://hooks.slack.com/<redacted>"],
      ["https://hooks.zapier.com/hooks/catch/123456/abcdef/", "https://hooks.zapier.com/<redacted>"],
      ["https://hook.eu1.make.com/abcdefghijklmnopqrstuvwxyz123456", "https://hook.eu1.make.com/<redacted>"],
      ["https://contoso.webhook.office.com/webhookb2/aaaa@bbbb/IncomingWebhook/cccc/dddd", "https://contoso.webhook.office.com/<redacted>"],
      ["https://prod-12.westus.logic.azure.com:443/workflows/abcdef/triggers/manual/paths/invoke?api-version=2016-06-01&sig=SECRETSIG", "https://prod-12.westus.logic.azure.com:443/<redacted>"],
      ["https://chat.googleapis.com/v1/spaces/AAAA/messages?key=KKK&token=TTT", "https://chat.googleapis.com/<redacted>"],
    ];
    for (const [u, want] of urls) {
      expect(scrubUrl(u), u).toBe(want);
      expect(scrubCredentials(`POST ${u} failed`), u).toBe(`POST ${want} failed`);
    }
    expect(scrubUrl("https://discord.com/channels/1/2")).toBe("https://discord.com/channels/1/2"); // an ordinary page
    expect(hostOnlyUrl("https://user:pw@example.com/hook/abc?x=1")).toBe("https://example.com/<redacted>");
  });

  it("encrypted columns, name/value tuples and sibling variants are redacted", () => {
    for (const k of ["accessTokenEnc", "refreshTokenEncrypted", "passwordEnc", "secretEnc", "access_token_enc", "sig"]) expect(isSecretKey(k), k).toBe(true);
    const S = "Zq9SuperSecretValue123";
    expect(JSON.stringify(scrubDeep([["STRIPE_SECRET_KEY", S], ["TIMEZONE", "Asia/Kolkata"]]))).toBe('[["STRIPE_SECRET_KEY","<redacted>"],["TIMEZONE","Asia/Kolkata"]]');
    for (const f of ["key", "name", "id", "integration"]) expect(JSON.stringify(scrubDeep({ [f]: "OPENAI_API_KEY", value: S })), f).not.toContain(S);
    expect(scrubCredentials(`{"key":"RESEND_API_KEY","value":"${S}"}`)).not.toContain(S);
    expect(scrubCredentials(`code=4/0AbCd redirect_uri=https://x/cb`)).not.toContain("0AbCd");
  });
});
