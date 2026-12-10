import "server-only";
import { cache } from "react";
import type { AccountKind } from "@opengmb/core/owner-mode";
import { actorContextFor } from "./auth";
import { requireUser } from "./guard";

/**
 * The account's sign-up answer, read once per request from the organization row that actorContextFor already loads (no
 * onboarding.get). A failed read throws like every other page read; it never falls back to "agency" silently.
 */
export const accountKind = cache(async (): Promise<AccountKind | null> => {
  const { userId } = await requireUser();
  return (await actorContextFor(userId)).accountKind;
});
