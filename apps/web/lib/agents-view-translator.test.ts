import { describe, expect, it } from "vitest";
import { createTranslator } from "next-intl";
import { PAGES } from "../messages/pages";
import { policyLine, previewRows, proposalTitle, type AgentsT } from "./agents";

// FX19: the proposals view once handed these helpers a translator that already added "proposals.", so production
// logged MISSING_MESSAGE agents.proposals.proposals.rowAction. With the agents-scoped translator every label resolves.
describe.each(["en", "hi", "es"] as const)("proposal helpers resolve every label (%s)", (locale) => {
  const t = createTranslator({ locale, messages: { agents: PAGES.agents[locale] }, namespace: "agents" }) as AgentsT;
  const previews = [
    undefined,
    { summary: "Would run reviews.reply. This action has no detailed preview; it runs as given.", diff: { input: { ok: true, text: "x" } } },
    { diff: { input: "raw" }, findings: { ok: false, violations: [{ severity: "block", ruleId: "no-links" }] } },
  ];
  it("prints no raw key or placeholder", () => {
    const lines: string[] = [];
    for (const p of previews) {
      lines.push(proposalTitle("reviews.reply", p, t), policyLine(p, t).text);
      for (const r of previewRows("reviews.reply", p, t)) lines.push(r.field, r.value === "reviews.reply" ? "" : r.value);
    }
    const labels = lines.filter(Boolean);
    expect(labels.length).toBeGreaterThan(8);
    for (const l of labels) expect(l).not.toMatch(/proposals\.|\{/);
    expect(proposalTitle("reviews.reply", undefined, t)).toContain("reviews.reply");
  });
});
