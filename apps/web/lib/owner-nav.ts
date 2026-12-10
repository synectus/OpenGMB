import type { AccountKind } from "@opengmb/core/owner-mode";
import type { OwnerNav } from "./nav";

/**
 * OM4: the owner navigation applies to an account that answered "my own business". An account that never answered
 * (null, made before OM3) keeps the full navigation however few locations it has: its sidebar does not change under it,
 * and it can opt in from the Account page. Home's layout still follows isOwnerMode (lib/home.ts).
 */
export function ownerNavFor(accountKind: AccountKind | null, locationIdsInScope: readonly string[]): OwnerNav | undefined {
  if (accountKind !== "own_business") return undefined;
  return { profileHref: locationIdsInScope.length === 1 ? `/locations/${locationIdsInScope[0]}` : "/locations" };
}

/**
 * Which way the Account page's menu switch points, or null when this person does not get one. The kind is saved on the
 * organization, so it changes the menu, Home and Reviews for everyone in it: only the organization's owner (not an admin)
 * can flip it, and an account with several clients is never offered the simple menu.
 */
export function modeSwitchFor(o: { role: string; kind: AccountKind | null; workspaces: number }): AccountKind | null {
  if (o.role !== "owner") return null;
  if (o.kind === "own_business") return "agency";
  return o.workspaces <= 1 ? "own_business" : null;
}
