// The browser only receives the namespaces of the route it is on. A namespace belongs in a set when
// a component that runs in the browser calls useTranslations("<name>"); server components use
// getTranslations and need nothing. Each set is rendered by <ClientMessages set="..."> in a layout
// (or page) of the route; the app/ root layout sends none, so public pages carry no translation
// JSON they do not use. An inner NextIntlClientProvider REPLACES the outer messages, so every set
// lists the full list for its subtree (the shell's namespaces plus its own). lib/client-messages.test.ts
// walks the import graph of every route file and fails if a useTranslations namespace is missing
// from the set that route renders under, so a forgotten one fails in CI, not as raw keys on screen.

import { privateSets } from "./client-private";

// Rendered by the (app) layout: the sidebar, header, command palette, bell, scope switcher.
const SHELL = ["assistant", "common", "liveStatus", "nav", "notifications", "problems", "scope", "search", "shell"];
const app = (...more: string[]) => [...SHELL, ...more];

export const MESSAGE_SETS = {
  ...privateSets(app),
  // app/layout.tsx: pages that need no client messages (/privacy, /terms, /help, /status, /l/...).
  root: [],
  // Public flows
  authForm: ["auth", "common"], // /sign-in, /sign-up
  resetFlow: ["auth", "authFlows"], // /forgot-password, /reset-password
  mfa: ["auth", "authFlows"], // /mfa/setup, /mfa/verify
  invite: ["authFlows"], // /invite
  oauthConsent: ["oauthConsent", "toolsets"], // /oauth/consent
  reportShare: ["reports"], // /r/[token]
  // Agency app
  app: SHELL,
  home: app("home", "reviews", "settingsStatus", "workspaces"),
  account: app("account", "auth", "authFlows", "twoFactor"),
  agents: app("agents", "settingsTeam", "toolsets"),
  approvals: app("approvals", "reviews"),
  audit: app("audit"),
  geogrid: app("geogrid"), // StaffMessages adds the staff-only geogridCost on top of this set
  locations: app("locations"),
  locationsAlerts: app("approvals", "locationHub", "locations"),
  locationsBulkEdit: app("approvals", "locationHub", "locations", "posts", "profile", "reviews"),
  locationsHealth: app("locationHub", "locations"),
  locationHub: app("aiVoice", "approvals", "locationHub", "locations"), // /locations/[id]
  locationChanges: app("approvals", "locationHub", "posts", "reviews"),
  locationHealth: app("locationHub"),
  locationMedia: app("locationHub", "posts", "reviews"),
  locationProfile: app("approvals", "common", "locationHub", "posts", "profile", "reviews"),
  performance: app("performance"),
  posts: app("approvals", "posts", "reviews"),
  reports: app("reports"),
  reviews: app("agents", "reviews", "reviewTopics", "reviewsTools"),
  seoKeywords: app("seoKeywords", "geogrid", "performance"), // the "Add your DataForSEO key" link reads geogrid; SeoStaffMessages adds the staff-only seoKeywordsCost on top of this set
  settings: app("settings"),
  settingsStatus: app("settingsStatus"),
  settingsTeam: app("settingsTeam", "toolsets"),
  settingsWebhooks: app("settingsWebhooks"),
  settingsWorkspace: app("aiVoice", "approvals", "settings"),
  welcome: app("locations", "welcome"),
  workspaces: app("settings", "workspaces"),
} satisfies Record<string, string[]>;

export type MessageSet = keyof typeof MESSAGE_SETS;

/** Every namespace any route sends. */
export const CLIENT_NAMESPACES = [...new Set(Object.values(MESSAGE_SETS).flat())].sort();

/** The listed namespaces of `all`. A name `all` lacks throws, so a typo fails the page, not silently. */
export function pickMessages<M extends Record<string, unknown>>(all: M, names: readonly string[]): Partial<M> {
  return Object.fromEntries(
    names.map((k) => {
      if (!(k in all)) throw new Error(`messages: unknown namespace "${k}"`);
      return [k, all[k]];
    }),
  ) as Partial<M>;
}

/**
 * `only` narrows a namespace of an already picked set to some of its top-level keys, for a route that uses a small part of a large
 * namespace (Home uses reviews.reply and reviews.violations, not the whole Reviews page copy). A key `all` lacks throws, as above.
 */
export function narrowMessages<M extends Record<string, unknown>>(picked: M, only: Record<string, readonly string[]>): M {
  const out: Record<string, unknown> = { ...picked };
  for (const [ns, keys] of Object.entries(only)) {
    const whole = out[ns] as Record<string, unknown> | undefined;
    if (!whole) throw new Error(`messages: "${ns}" is not in the set, so it cannot be narrowed`);
    out[ns] = Object.fromEntries(
      keys.map((k) => {
        if (!(k in whole)) throw new Error(`messages: unknown key "${ns}.${k}"`);
        return [k, whole[k]];
      }),
    );
  }
  return out as M;
}
