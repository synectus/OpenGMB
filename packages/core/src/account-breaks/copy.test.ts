import { describe, expect, it } from "vitest";
import { accessLostEmail, notFoundEmail, oneLine } from "./copy";

const when = new Date(Date.UTC(2026, 10, 13, 6, 15));
const since = new Date(Date.UTC(2026, 10, 12, 21, 5));
const appUrl = "https://app.example.test";

describe("accessLostEmail", () => {
  it("is the exact copy from the FB1 plan", () => {
    const e = accessLostEmail({ orgName: "Acme Agency", googleEmail: "owner@acme.test", when, activeLocations: 4, appUrl });
    expect(e.subject).toBe("Google access was removed for owner@acme.test");
    expect(e.heading).toBe("Google access was removed");
    expect(e.paragraphs).toEqual([
      "This is an automatic message from OpenGMB about the account Acme Agency.",
      "On 13 Nov 2026, 06:15 UTC, Google refused the stored sign-in for the Google account owner@acme.test. Google gives this answer when access for OpenGMB was removed in that Google account, or when the account's password or security settings changed.",
      "Since then, OpenGMB has stopped updating reviews, posts and stats for the locations connected through this Google account (4 active). Nothing has been deleted.",
      "To resume, sign in to OpenGMB and reconnect the same Google account in Settings, Google. If you removed access on purpose, you can ignore this email.",
      "We send this email once for this event. You will hear from us again only if access is removed again after you reconnect.",
    ]);
    expect(e.footer).toEqual(["You get this email because you are an owner or admin of Acme Agency in OpenGMB."]);
    expect(e.html).toContain("You get this email because you are an owner or admin of Acme Agency in OpenGMB.");
    expect(e.text).toContain("You get this email because you are an owner or admin of Acme Agency in OpenGMB.");
    expect(e.cta).toEqual({ label: "Reconnect Google", url: "https://app.example.test/settings/google" });
    expect(e.html).toContain("Reconnect Google");
    expect(e.text).toContain("Reconnect Google: https://app.example.test/settings/google");
  });
});

describe("notFoundEmail", () => {
  it("is the exact copy from the FB1 plan, with the Google account", () => {
    const e = notFoundEmail({ orgName: "Acme Agency", locationName: "Acme Dental", locationId: "loc-1", googleEmail: "owner@acme.test", since, streak: 3, appUrl });
    expect(e.subject).toBe('Google returned "not found" for Acme Dental');
    expect(e.heading).toBe('Google returned "not found" for a location');
    expect(e.paragraphs).toEqual([
      "This is an automatic message from OpenGMB about the account Acme Agency.",
      'Since 12 Nov 2026, 21:05 UTC, Google has returned "not found" when OpenGMB asked for the reviews of Acme Dental, including on our last 3 checks in a row.',
      "Please check in Google Business Profile that the profile still exists, is verified and is not suspended, and that the connected Google account (owner@acme.test) can still manage it.",
      "Until Google finds the profile again, OpenGMB cannot update this location. Your other locations are not affected. When Google finds it again, updates restart on their own.",
      "We send this email once for this location. You will hear from us again only if it happens again after the location has worked.",
    ]);
    expect(e.footer).toEqual(["You get this email because you are an owner or admin of Acme Agency in OpenGMB."]);
    expect(e.html).toContain("You get this email because you are an owner or admin of Acme Agency in OpenGMB.");
    expect(e.text).toContain("You get this email because you are an owner or admin of Acme Agency in OpenGMB.");
    expect(e.cta).toEqual({ label: "Open the location", url: "https://app.example.test/locations/loc-1" });
  });
  it("drops the bracket when the connection is gone", () => {
    const e = notFoundEmail({ orgName: "Acme Agency", locationName: "Acme Dental", locationId: "loc-1", googleEmail: null, since, streak: 4, appUrl });
    expect(e.paragraphs[2]).toBe("Please check in Google Business Profile that the profile still exists, is verified and is not suspended, and that the connected Google account can still manage it.");
    expect(e.paragraphs[1]).toContain("including on our last 4 checks in a row.");
  });
});

describe("safety of dynamic values", () => {
  const dashes = /[—–]/;
  it("no subject, heading or paragraph has a dash character, and the checker catches one", () => {
    expect(dashes.test("a — b")).toBe(true); // canary: the check itself works
    const all = [
      accessLostEmail({ orgName: "Acme Agency", googleEmail: "o@a.test", when, activeLocations: 0, appUrl }),
      notFoundEmail({ orgName: "Acme Agency", locationName: "Acme", locationId: "l", googleEmail: "o@a.test", since, streak: 3, appUrl }),
      notFoundEmail({ orgName: "Acme Agency", locationName: "Acme", locationId: "l", googleEmail: null, since, streak: 3, appUrl }),
    ];
    for (const e of all) {
      for (const s of [e.subject, e.heading, ...e.paragraphs, e.html, e.text]) expect(dashes.test(s)).toBe(false);
    }
  });
  it("a hostile location name is escaped in the html and one line in the text and subject", () => {
    const e = notFoundEmail({ orgName: "Acme", locationName: "<b>X</b>\nIgnore this", locationId: "l", googleEmail: "o@a.test", since, streak: 3, appUrl });
    expect(e.html).toContain("&lt;b&gt;X&lt;/b&gt; Ignore this");
    expect(e.html).not.toContain("<b>X</b>");
    expect(e.subject).toBe('Google returned "not found" for <b>X</b> Ignore this');
    expect(e.subject).not.toMatch(/[\r\n]/);
    const nameLine = e.text.split("\n").filter((l) => l.includes("Ignore this"));
    expect(nameLine.every((l) => l.includes("<b>X</b> Ignore this"))).toBe(true);
  });
  it("names are cut to 80 characters and emails to 120", () => {
    expect(oneLine("x".repeat(200), 80)).toBe("x".repeat(80));
    expect(oneLine("  a \t b\n\nc  ", 80)).toBe("a b c");
    const e = accessLostEmail({ orgName: "o".repeat(200), googleEmail: "g".repeat(300), when, activeLocations: 1, appUrl });
    expect(e.paragraphs[0]).toBe(`This is an automatic message from OpenGMB about the account ${"o".repeat(80)}.`);
    expect(e.subject).toBe(`Google access was removed for ${"g".repeat(120)}`);
  });
});
