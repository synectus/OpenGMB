import { and, desc, eq } from "drizzle-orm";
import { locations, profileSnapshots, type Tx } from "@opengmb/db";
import { cityFromAddress } from "../posts/bulk/variables";
import { addMonths, lastCompleteMonth, monthsBetween } from "../performance/dates";
import { topKeywords } from "../performance/queries";

/**
 * FX14: what the description and reply drafts know about a business, read on the server from the location row and its
 * newest stored profile snapshot (the merchant view the nightly watch keeps). The caller never has to send it.
 * The caps keep the prompt small: a long service list or description cannot grow the cost without limit.
 */
export const FACT_CAPS = {
  services: 12,
  serviceDescriptionChars: 110,
  places: 6,
  attributes: 6,
  keywords: 8,
  /** Rows read before brand terms are dropped, so a brand-heavy list still leaves 8 real ones. */
  keywordPool: 30,
  keywordMonths: 3,
  currentDescriptionChars: 1500,
} as const;

export type BusinessFacts = {
  name: string;
  /** Locality from the storefront address, or the city read from the address summary. */
  city: string | null;
  /** Sublocality (neighbourhood) when the address has one. */
  area: string | null;
  primaryCategory: string | null;
  additionalCategories: string[];
  services: { name: string; description: string | null }[];
  /** Service-area places Google lists (cities or regions served). */
  places: string[];
  openingYear: number | null;
  /** Profile attributes that are switched on, in plain words. */
  attributes: string[];
  currentDescription: string | null;
};

/** What a caller may add or override. */
export type CallerFacts = {
  /** Display names; the first is the primary category. */
  categories?: string[] | undefined;
  services?: string[] | undefined;
  currentDescription?: string | undefined;
};

const clip = (s: string, n: number) => (Array.from(s).length > n ? `${Array.from(s).slice(0, n).join("").trimEnd()}...` : s);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const key = (s: string) => s.trim().toLowerCase();

/** `categories/gcid:auto_body_shop` -> `auto body shop`. Free text stays as it is. The snapshot keeps ids only. */
export function categoryLabel(id: string): string {
  return id.replace(/^categories\//, "").replace(/^gcid:/, "").replace(/_/g, " ").trim();
}

/** `attributes/has_wheelchair_accessible_entrance` -> `has wheelchair accessible entrance`. */
function attributeLabel(name: string): string {
  return name.replace(/^attributes\//, "").replace(/_/g, " ").trim();
}

type Item = {
  freeFormServiceItem?: { label?: { displayName?: unknown; description?: unknown } };
  structuredServiceItem?: { serviceTypeId?: unknown; description?: unknown };
};

function servicesOf(items: unknown): BusinessFacts["services"] {
  if (!Array.isArray(items)) return [];
  const out: BusinessFacts["services"] = [];
  for (const i of items as Item[]) {
    const free = str(i?.freeFormServiceItem?.label?.displayName);
    const typeId = str(i?.structuredServiceItem?.serviceTypeId);
    const name = free ?? (typeId ? typeId.replace(/^.*:/, "").replace(/_/g, " ") : null);
    if (!name || out.some((o) => key(o.name) === key(name))) continue;
    out.push({ name, description: str(i?.freeFormServiceItem?.label?.description) ?? str(i?.structuredServiceItem?.description) });
  }
  return out;
}

function attributesOf(attrs: unknown): string[] {
  if (!attrs || typeof attrs !== "object") return [];
  const out: string[] = [];
  for (const [name, v] of Object.entries(attrs as Record<string, { values?: unknown[] } | null>)) {
    if (Array.isArray(v?.values) && v.values.length > 0 && v.values.every((x) => x === true)) out.push(attributeLabel(name));
  }
  return out.sort();
}

/** The facts the server knows for one active location. Read only. */
export async function loadBusinessFacts(
  tx: Tx,
  loc: Pick<typeof locations.$inferSelect, "id" | "orgId" | "name" | "title" | "addressSummary" | "primaryCategory">,
): Promise<BusinessFacts> {
  const [snap] = await tx
    .select({ data: profileSnapshots.data })
    .from(profileSnapshots)
    .where(and(eq(profileSnapshots.orgId, loc.orgId), eq(profileSnapshots.locationId, loc.id)))
    .orderBy(desc(profileSnapshots.takenAt))
    .limit(1);
  const snapshot = snap?.data as
    | { fields?: Record<string, unknown>; attributes?: Record<string, unknown> }
    | undefined;
  const f = snapshot?.fields ?? {};
  const cats = f.categories as { primaryCategory?: { name?: string }; additionalCategories?: { name?: string }[] } | null | undefined;
  const addr = f.storefrontAddress as Record<string, unknown> | null | undefined;
  const places = (f.serviceArea as { places?: { placeInfos?: { placeName?: string }[] } } | null | undefined)?.places?.placeInfos;
  const year = (f.openingDate as { year?: number } | null | undefined)?.year;
  const primary = str(cats?.primaryCategory?.name) ?? loc.primaryCategory;

  return {
    name: loc.title ?? loc.name,
    city: str(addr?.locality) ?? cityFromAddress(loc.addressSummary),
    area: str(addr?.sublocality),
    primaryCategory: primary ? categoryLabel(primary) : null,
    additionalCategories: (cats?.additionalCategories ?? []).map((c) => str(c.name)).filter((n): n is string => n !== null).map(categoryLabel),
    services: servicesOf(f.serviceItems),
    places: (places ?? []).map((p) => str(p.placeName)).filter((n): n is string => n !== null),
    openingYear: typeof year === "number" && year > 1800 ? year : null,
    attributes: attributesOf(snapshot?.attributes),
    currentDescription: str(f.description),
  };
}

/** Caller-passed facts win: their categories replace ours, their current text replaces ours, their services come first and add to ours. */
export function withCallerFacts(facts: BusinessFacts, c: CallerFacts): BusinessFacts {
  const out = { ...facts };
  if (c.categories?.length) {
    out.primaryCategory = c.categories[0]!;
    out.additionalCategories = c.categories.slice(1);
  }
  if (c.currentDescription) out.currentDescription = c.currentDescription;
  if (c.services?.length) {
    const known = new Map(facts.services.map((s) => [key(s.name), s]));
    const merged = c.services.map((name) => known.get(key(name)) ?? { name, description: null });
    const seen = new Set(merged.map((s) => key(s.name)));
    out.services = [...merged, ...facts.services.filter((s) => !seen.has(key(s.name)))];
  }
  return out;
}

const GENERIC_NAME_WORDS = new Set(["the", "and", "of", "inc", "llc", "ltd", "co", "company", "corp", "pty", "pllc", "pc", "group", "services", "service"]);
const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);

/**
 * Drop search terms that are a search for the business by name. The name's distinctive words are the ones that no category,
 * service, place or the city uses (whole words; a category or service word also matches by its first four letters). A term is a brand search when it contains those words together, in order
 * ("lone star collision houston", "lone star body shop", "parker plumbing reviews"); for a name with one distinctive word, when
 * it contains that word; or when it is the whole name. "dental implants" for "Bright Smile Dental", "family dentist near me"
 * for "Family Dental Care", "plumber katy" for "Katy Plumbing Pros" serving Katy, and "dentist houston" for "Houston Smile
 * Dental" are real searches and stay.
 */
export function nonBrandKeywords(keywords: string[], facts: BusinessFacts): string[] {
  const generic = new Set<string>();
  for (const text of [facts.city, facts.area, ...facts.places]) for (const w of words(text ?? "")) generic.add(w);
  // Category and service words also match by their first four letters ("dental" for "dentist", "plumbing" for "plumber");
  // places and the city never do, so "parker" stays a brand word in "Parkersburg".
  const stems = new Set<string>();
  for (const text of [facts.primaryCategory, ...facts.additionalCategories, ...facts.services.map((s) => s.name)]) {
    for (const w of words(text ?? "")) {
      generic.add(w);
      if (w.length >= 4) stems.add(w.slice(0, 4));
    }
  }
  const nameWords = words(facts.name);
  const distinctive = nameWords.filter((w) => !GENERIC_NAME_WORDS.has(w) && !generic.has(w) && !(w.length >= 4 && stems.has(w.slice(0, 4))));
  const whole = nameWords.join(" ");
  const holds = (kw: string[]) =>
    distinctive.length > 0 && kw.some((_, i) => distinctive.every((w, j) => kw[i + j] === w));
  return keywords.filter((k) => {
    const all = words(k);
    // "smith and sons" is the same search as "smith sons": the filler words are left out of the term as they are of the name.
    const kw = all.filter((w) => !GENERIC_NAME_WORDS.has(w));
    return all.length > 0 && all.join(" ") !== whole && !holds(kw);
  });
}

/** The location's top non-brand search terms from the stored Performance data (visible counts only), at most FACT_CAPS.keywords. */
export async function loadSearchKeywords(tx: Tx, locationId: string, facts: BusinessFacts): Promise<string[]> {
  const end = lastCompleteMonth(new Date());
  const months = monthsBetween(addMonths(end, -(FACT_CAPS.keywordMonths - 1)), end);
  const rows = await topKeywords(tx, { locationIds: [locationId], months, limit: FACT_CAPS.keywordPool });
  return nonBrandKeywords(
    rows.filter((k) => k.value > 0).map((k) => k.keyword),
    facts,
  ).slice(0, FACT_CAPS.keywords);
}

/** The `<source>` lines for a description prompt: fixed labels, capped lists. */
export function descriptionFactLines(facts: BusinessFacts): string[] {
  const where = [facts.area, facts.city].filter((x): x is string => Boolean(x)).join(", ");
  return [
    `Business: ${facts.name}`,
    ...(facts.primaryCategory ? [`Main category: ${facts.primaryCategory}`] : []),
    ...(facts.additionalCategories.length ? [`Other categories: ${facts.additionalCategories.slice(0, 6).join("; ")}`] : []),
    ...(where ? [`Located in: ${where}`] : []),
    ...(facts.places.length ? [`Areas served: ${facts.places.slice(0, FACT_CAPS.places).join("; ")}`] : []),
    ...(facts.openingYear ? [`Opening year (as set on the profile): ${facts.openingYear}`] : []),
    ...(facts.services.length
      ? [
          "Services:",
          ...facts.services.slice(0, FACT_CAPS.services).map((s) => `- ${s.name}${s.description ? `: ${clip(s.description, FACT_CAPS.serviceDescriptionChars)}` : ""}`),
        ]
      : []),
    ...(facts.attributes.length ? [`Profile attributes that are switched on: ${facts.attributes.slice(0, FACT_CAPS.attributes).join("; ")}`] : []),
    ...(facts.currentDescription
      ? [`Current description (keep every true fact the owner wrote, improve how it reads):\n${clip(facts.currentDescription, FACT_CAPS.currentDescriptionChars)}`]
      : []),
  ];
}

/** A few lines about the business for a positive reply: type, city and the top services. Never sent for 1-3 star or restricted replies. */
export function replyFactLines(facts: BusinessFacts): string[] {
  return [
    ...(facts.primaryCategory ? [`Business type: ${facts.primaryCategory}`] : []),
    ...(facts.city ? [`City: ${facts.city}`] : []),
    ...(facts.services.length ? [`Main services: ${facts.services.slice(0, 5).map((s) => s.name).join("; ")}`] : []),
  ];
}
