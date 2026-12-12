import { describe, expect, it } from "vitest";
import { FEED_CAP, feedItems, reviewDeepLink, safeNextPath, signInUrlFor } from "./owner-feed";

const r = (id: string, rating: number | null, replyStage = "needs_reply") => ({ id, rating, replyStage });

describe("feedItems (moved from the web, same rule)", () => {
  it("shows at most FEED_CAP, low stars first, then the rest in the order given", () => {
    const items = [r("a", 5), r("b", 1), r("c", 4), r("d", 2), r("e", 5), r("f", 5), r("g", 3)];
    const { cards, more } = feedItems(items, false, 3);
    expect(cards.map((c) => c.id)).toEqual(["b", "d", "g", "a", "c"]);
    expect(FEED_CAP).toBe(5);
    expect(more).toBe(true);
  });
  it("leaves out stages that are not cards (failed, replied)", () => {
    expect(feedItems([r("a", 1, "failed"), r("b", 1, "replied"), r("c", 1, "draft")], false, 3).cards.map((c) => c.id)).toEqual(["c"]);
  });
});

describe("reviewDeepLink", () => {
  it("Home card when the feed shows it, Reviews otherwise; both carry the target in the query", () => {
    expect(reviewDeepLink("abc", true)).toBe("/?review=abc&focus=reply");
    expect(reviewDeepLink("abc", false)).toBe("/reviews?review=abc&focus=reply");
  });
});

describe("safeNextPath", () => {
  it("keeps Home and Reviews with their query", () => {
    expect(safeNextPath("/?review=abc&focus=reply")).toBe("/?review=abc&focus=reply");
    expect(safeNextPath("/reviews?review=1&focus=reply")).toBe("/reviews?review=1&focus=reply");
    expect(safeNextPath("/reviews")).toBe("/reviews");
    expect(safeNextPath(`/reviews?q=${"a".repeat(2000)}`)).not.toBe("/");
  });
  it("drops a hash", () => {
    expect(safeNextPath("/reviews?review=1#x")).toBe("/reviews?review=1");
  });
  it("canary: anything that could leave the site, climb out, or is not Home or Reviews becomes /", () => {
    const bad = [
      "https://evil.test/", "//evil.test", "/\\evil.test", "\\\\evil.test", "javascript:alert(1)", "", null, undefined, "x/y",
      "/%2Fevil.test", "/%2fevil.test", "/%5Cevil.test", "/%5cevil.test", "/reviews%2F..%2Fx", "/%2fsign-in",
      "/a%0ab", "/a\nb", "/a\tb", "/reviews?x=\\y", "/..", "/../reviews", "/./../..//evil.com", "/reviews/../account", "/reviews/%2e%2e/account", "/reviews/..;/admin", "/reviews/x", `/reviews?${"a".repeat(2100)}`,
      "/api", "/api/auth/x", "/oauth/consent", "/sign-in", "/SIGN-IN", "/sign-in?next=/x", "/account", "/settings/tokens", "/reviewsx",
    ];
    for (const b of bad) expect(safeNextPath(b as string | null | undefined), String(b)).toBe("/");
  });
  it("whatever it returns is accepted by better-auth's relative-URL rule, so Google and magic-link callbackURLs never fail where password sign-in works", () => {
    // The rule as better-auth 1.7.7 states it (dist/auth/trusted-origins.mjs isSafeRelativeURL).
    const betterAuthSafe = (v: string) => {
      if (!v.startsWith("/") || v.startsWith("//") || v.includes("\\") || /\p{Cc}/u.test(v)) return false;
      const end = v.search(/[?#]/);
      if (/%(2f|5c)/i.test(end === -1 ? v : v.slice(0, end))) return false;
      return new URL(v, "http://x.invalid").origin === "http://x.invalid";
    };
    let kept = 0;
    for (const v of ["/", "/?review=a", "/reviews?review=a&focus=reply", "/reviews?x=1", "/reviews?q=%2F", "/?review=a%20b"]) {
      const r = safeNextPath(v);
      if (r !== "/") kept++;
      expect(betterAuthSafe(r), v).toBe(true);
    }
    expect(kept).toBeGreaterThan(3);
  });
});

describe("signInUrlFor", () => {
  it("carries a deep link through sign-in, query included", () => {
    expect(signInUrlFor("/?review=abc&focus=reply")).toBe("/sign-in?next=%2F%3Freview%3Dabc%26focus%3Dreply");
    expect(decodeURIComponent(signInUrlFor("/reviews?review=1&focus=reply").split("next=")[1]!)).toBe("/reviews?review=1&focus=reply");
  });
  it("nowhere special, or not a safe place: plain sign-in", () => {
    expect(signInUrlFor("/")).toBe("/sign-in");
    expect(signInUrlFor("//evil.test")).toBe("/sign-in");
  });
});
