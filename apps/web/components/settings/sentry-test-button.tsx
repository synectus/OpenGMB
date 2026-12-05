"use client";

import { secondaryButtonClass } from "../ui";

/**
 * OBS1: proves the browser reaches the error server. The throw is inside a timer so the frame is in our own bundle
 * (the source map can be judged) and the click handler itself does not fail. Shown only when the build has a DSN.
 */
export function SentryTestButton({ label }: { label: string }) {
  return (
    <button
      type="button"
      className={secondaryButtonClass}
      onClick={() => {
        setTimeout(() => {
          const e = new Error("Sentry test event from browser");
          e.name = "SentryTestEvent";
          throw e;
        }, 0);
      }}
    >
      {label}
    </button>
  );
}
