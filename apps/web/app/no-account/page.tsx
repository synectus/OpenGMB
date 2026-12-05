import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { orgIdsOfUser, requireAuthenticatedUser } from "@opengmb/core";
import { NoAccount } from "../../components/no-account";
import { getAuth, getDb } from "../../lib/auth";

// FX9: where a signed-in person with no membership is sent (lib/auth.ts actorContextFor). Outside (app), so it needs no
// organization. proxy.ts sends signed-out visitors to sign-in. Someone who has a membership again (re-invited) goes home.
export default async function NoAccountPage() {
  const session = await getAuth().api.getSession({ headers: await headers() });
  let userId: string | null = null;
  try {
    userId = requireAuthenticatedUser(session).userId;
  } catch {
    // Not a usable session (for example two-factor still to do): the page says nothing about any account, so show it.
  }
  if (userId && (await orgIdsOfUser(getDb(), userId)).length > 0) redirect("/");
  return <NoAccount />;
}
