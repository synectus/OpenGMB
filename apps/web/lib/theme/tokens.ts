// apps/web/lib/theme/tokens.ts
// The single source of colour for the web app. Values: approved canvas 0 (SynGMB UI, 2026-10-18)
// and the Synectus brand tokens (verified 2026-08-22).
// Names follow shadcn/ui so generated components work unchanged; the rest are SynGMB additions.
// tokens.test.ts checks every text pair against WCAG AA in both themes.

export const LIGHT = {
  background: "#faf9fc",
  foreground: "#18151f",
  card: "#ffffff",
  "card-foreground": "#18151f",
  popover: "#ffffff",
  "popover-foreground": "#18151f",
  primary: "#6d35bf",
  "primary-foreground": "#ffffff",
  "primary-hover": "#57279e",
  secondary: "#f4eff9",
  "secondary-foreground": "#18151f",
  muted: "#f4eff9",
  "muted-foreground": "#5c5468",
  accent: "#ede6f5",
  "accent-foreground": "#18151f",
  destructive: "#c62a40",
  "destructive-foreground": "#ffffff",
  border: "#e6dff0",
  input: "#8c7fa3",
  ring: "#8155ee",
  brand: "#8155ee",
  "brand-foreground": "#ffffff",
  "brand-text": "#6d35bf",
  "brand-tint": "#f4eff9",
  overlay: "#18151f",
  "chart-1": "#8155ee",
  good: "#0b7a43",
  "good-bg": "#e8f6ee",
  "good-border": "#b6e2c6",
  warn: "#8a5f00",
  "warn-bg": "#fff6db",
  "warn-border": "#f1d98c",
  info: "#2f5fb8",
  "info-bg": "#ecf2ff",
  "info-border": "#c9d6f5",
  bad: "#c62a40",
  "bad-bg": "#fdeeed",
  "bad-border": "#f5c2bd",
  agent: "#6a55e0",
  "agent-bg": "#f4eff9",
  "agent-border": "#d9cee8",
  "band-1": "#0b7a43",
  "band-1-foreground": "#ffffff",
  "band-2": "#4d7c0f",
  "band-2-foreground": "#ffffff",
  "band-3": "#a16207",
  "band-3-foreground": "#ffffff",
  "band-4": "#c92a6b",
  "band-4-foreground": "#ffffff",
  "band-5": "#5f6773",
  "band-5-foreground": "#ffffff",
} as const;

export type TokenName = keyof typeof LIGHT;
export type Tokens = Record<TokenName, string>;

export const DARK: Tokens = {
  background: "#08080b",
  foreground: "#f4f2f8",
  card: "#111015",
  "card-foreground": "#f4f2f8",
  popover: "#151219",
  "popover-foreground": "#f4f2f8",
  primary: "#a07cff",
  "primary-foreground": "#0c0712",
  "primary-hover": "#b499ff",
  secondary: "#151219",
  "secondary-foreground": "#f4f2f8",
  muted: "#0e0b12",
  "muted-foreground": "#9995a5",
  accent: "#1d1726",
  "accent-foreground": "#f4f2f8",
  destructive: "#ff7a8c",
  "destructive-foreground": "#0c0712",
  border: "#2b2536",
  input: "#5c5070",
  ring: "#a07cff",
  brand: "#a07cff",
  "brand-foreground": "#0c0712",
  "brand-text": "#c9a8ff",
  "brand-tint": "#21182e",
  overlay: "#000000",
  "chart-1": "#a07cff",
  good: "#4cc98b",
  "good-bg": "#123222",
  "good-border": "#1f4a33",
  warn: "#f2b42e",
  "warn-bg": "#2a2110",
  "warn-border": "#5a4514",
  info: "#a3baff",
  "info-bg": "#16254a",
  "info-border": "#2b3f72",
  bad: "#ff7a8c",
  "bad-bg": "#3a1614",
  "bad-border": "#6b2a25",
  agent: "#c9a8ff",
  "agent-bg": "#21182e",
  "agent-border": "#382c45",
  // Rank bands are a data encoding: identical in both themes, rank printed in every cell.
  "band-1": "#0b7a43",
  "band-1-foreground": "#ffffff",
  "band-2": "#4d7c0f",
  "band-2-foreground": "#ffffff",
  "band-3": "#a16207",
  "band-3-foreground": "#ffffff",
  "band-4": "#c92a6b",
  "band-4-foreground": "#ffffff",
  "band-5": "#5f6773",
  "band-5-foreground": "#ffffff",
};

export const TOKEN_NAMES = Object.keys(LIGHT) as TokenName[];

const NAMES = new Set<string>(TOKEN_NAMES);
const HEX = /^#[0-9a-f]{6}$/i;

// Only known token names with #rrggbb values reach the stylesheet, so a bad value cannot break out.
const decls = (t: Partial<Tokens>) =>
  Object.entries(t)
    .filter(([k, v]) => NAMES.has(k) && typeof v === "string" && HEX.test(v))
    .map(([k, v]) => `--${k}:${v}`)
    .join(";");

/**
 * CSS variables for both themes. `data-theme` on <html> forces a theme; without it the system
 * preference decides. Later <style> tags with the same selectors (agency branding) override.
 */
export function themeCss(light: Partial<Tokens> = LIGHT, dark: Partial<Tokens> = DARK): string {
  return [
    `:root{color-scheme:light;${decls(light)}}`,
    `:root[data-theme="dark"]{color-scheme:dark;${decls(dark)}}`,
    `@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){color-scheme:dark;${decls(dark)}}}`,
  ].join("\n");
}
