// OM3: owner mode (one business, one person) versus agency mode. Dependency-free on purpose: the web
// imports it as "@opengmb/core/owner-mode" from client components, and the worker (OM8 digest) from Node.

/** Home's owner layout covers up to this many active locations (apps/web/lib/home.test.ts pins the web's number equal). */
export const HOME_OWNER_MAX_LOCATIONS = 3;

/** The answer to "do you run your own business or manage clients?", asked once at sign-up. */
export const ACCOUNT_KINDS = ["own_business", "agency"] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

/**
 * The one rule for the owner layout. An explicit answer wins; an account that never answered (every
 * account made before OM3) is decided by how many locations are active, as Home always did.
 */
export function isOwnerMode(o: { accountKind: AccountKind | null; activeLocations: number }): boolean {
  if (o.accountKind === "own_business") return true;
  if (o.accountKind === "agency") return false;
  return o.activeLocations <= HOME_OWNER_MAX_LOCATIONS;
}
