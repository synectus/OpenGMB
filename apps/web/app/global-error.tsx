"use client";

import { useEffect } from "react";

// Replaces the root layout when the layout itself fails, so no theme tokens, i18n or CSS are available here:
// plain markup, system fonts, no colour. Reports the error only when the build has a DSN.
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    if (process.env.NEXT_PUBLIC_SENTRY_DSN) void import("@sentry/nextjs").then((S) => S.captureException(error));
  }, [error]);
  return (
    <html lang="en">
      <body style={{ fontFamily: "system-ui, sans-serif", margin: 0, padding: "24px 16px" }}>
        <main style={{ maxWidth: 440, margin: "0 auto" }}>
          <h1 style={{ fontSize: 24 }}>Something went wrong</h1>
          <p>The page could not be shown. Please try again.</p>
          <button type="button" onClick={() => reset()} style={{ minHeight: 44, padding: "0 16px", fontSize: 16 }}>
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
