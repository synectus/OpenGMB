import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";
import { MESSAGES } from "../messages";
import { WhyThisDraft } from "../components/why-this-draft";

// FX14: the notes under an AI draft.
const render = (locale: "en" | "es" | "hi", notes: string[]) =>
  renderToStaticMarkup(
    createElement(
      NextIntlClientProvider,
      { locale, messages: MESSAGES[locale] } as unknown as ComponentProps<typeof NextIntlClientProvider>,
      createElement(WhyThisDraft, { notes }),
    ),
  );

describe("WhyThisDraft", () => {
  it("lists every note under a collapsed 'Why this draft' summary", () => {
    const html = render("en", ["Named the category and city first.", "Kept free estimates from the current text."]);
    expect(html).toContain("<details");
    expect(html).not.toContain("<details open"); // collapsed until the browser says the screen is wide
    expect(html).toContain("Why this draft");
    expect(html).toContain("Named the category and city first.");
    expect(html).toContain("Kept free estimates from the current text.");
    expect(html).toContain("not saved or published");
  });
  it("renders nothing without notes", () => {
    expect(render("en", [])).toBe("");
  });
  it("is translated", () => {
    expect(render("es", ["x"])).toContain("Por qué este borrador");
    expect(render("hi", ["x"])).toContain("यह मसौदा ऐसा क्यों है");
  });
});
