import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SentryTestButton } from "../components/settings/sentry-test-button";

describe("SentryTestButton", () => {
  it("renders the given label as a button", () => {
    const html = renderToStaticMarkup(createElement(SentryTestButton, { label: "Send a test error" }));
    expect(html).toContain("<button");
    expect(html).toContain("Send a test error");
  });
});
