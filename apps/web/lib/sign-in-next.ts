// OM8: where sign-in sends a person afterwards. The form keeps the target for the two-factor page, which is a different page load.
import { safeNextPath } from "@opengmb/core/owner-feed";

export const NEXT_KEY = "opengmb-sign-in-next";

/** The saved target, used once; "/" when there is none or it is not a path on this site. */
export function takeNext(): string {
  try {
    const v = sessionStorage.getItem(NEXT_KEY);
    sessionStorage.removeItem(NEXT_KEY);
    return safeNextPath(v);
  } catch {
    return "/";
  }
}
