// FX10: the approval queue's status chips and empty states are plain sentences, in every language.
import { describe, expect, it } from "vitest";
import { PAGES } from "../messages/pages";
import { statusLabel } from "./labels";

const STATUSES = ["pending_approval", "blocked", "failed", "approved", "conflict"] as const;
const LANGS = ["en", "hi", "es"] as const;

describe("reviews approval queue copy", () => {
  for (const lang of LANGS) {
    const q = PAGES.reviews[lang].queue;
    it(`${lang}: every status has its own chip label and its own empty sentence`, () => {
      expect(Object.keys(q.status).sort()).toEqual([...STATUSES].sort()); // canary: all five are present
      expect(Object.keys(q.empty).sort()).toEqual([...STATUSES].sort());
      expect(new Set(STATUSES.map((s) => q.status[s])).size).toBe(STATUSES.length);
      expect(new Set(STATUSES.map((s) => q.empty[s])).size).toBe(STATUSES.length);
    });
  }
  it("hi and es empty states and chips are translated, not copies of the English", () => {
    for (const lang of ["hi", "es"] as const) {
      for (const s of STATUSES) {
        expect(PAGES.reviews[lang].queue.empty[s]).not.toBe(PAGES.reviews.en.queue.empty[s]);
        expect(PAGES.reviews[lang].queue.status[s]).not.toBe(PAGES.reviews.en.queue.status[s]);
      }
    }
  });
  it("en: chip labels are the shared status labels, capitalised, and no empty state is a '{status}' template", () => {
    const q = PAGES.reviews.en.queue;
    for (const s of STATUSES) {
      expect(q.status[s]).toBe(statusLabel(s));
      expect(q.status[s][0]).toBe(q.status[s][0]!.toUpperCase());
      expect(q.empty[s]).not.toMatch(/^Nothing is/);
    }
  });
  it("es: chips start with a capital", () => {
    for (const s of STATUSES) expect(PAGES.reviews.es.queue.status[s][0]).toBe(PAGES.reviews.es.queue.status[s][0]!.toUpperCase());
  });
});
