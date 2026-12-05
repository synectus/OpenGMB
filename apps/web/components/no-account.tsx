import Link from "next/link";
import { Card, linkClass } from "./ui";
import { SignOutButton } from "./sign-out-button";

/**
 * FX9: shown instead of the app when a signed-in person has no membership left (their account was deleted, or they were
 * removed from it). It never says who did it or what the account was called. A signed-in person cannot create another
 * account from here, so the way out is to sign out (the sign-in page links to sign-up) or ask for help.
 */
export function NoAccount() {
  return (
    <Card title="This account is gone" description="This OpenGMB account was deleted or you were removed from it.">
      <div className="flex flex-col gap-3">
        <SignOutButton />
        <Link href="/help" className={`${linkClass} text-center`}>
          Contact support
        </Link>
      </div>
    </Card>
  );
}
