#!/bin/sh
# OBS2: run at image BUILD, after `next build`. Browser source maps must never be downloadable, so they leave the served
# directory (.next/static is public) and go to a private one next to the app that only upload-sourcemaps.sh reads.
#   1. glitchtip-cli sourcemaps inject: adds a debug id to each script and its map (no token needed; this is why it can run at build)
#   2. copy the scripts and maps to <web>/.sourcemaps/static
#   3. delete every .map under <web>/.next/static (server maps are not served and are left alone)
# Without NEXT_PUBLIC_SENTRY_DSN no maps were emitted (next.config.ts), so the script does nothing.
# Usage: hide-sourcemaps.sh [web app directory, default apps/web]
set -e
web="${1:-apps/web}"
static="$web/.next/static"
private="$web/.sourcemaps/static"
# No DSN: no browser maps were emitted, so there is nothing to do (server maps, if any, are never touched).
[ -n "$NEXT_PUBLIC_SENTRY_DSN" ] || exit 0
[ -d "$static" ] || exit 0
if [ -n "$(find "$static" -name '*.map' -type f | head -n 1)" ]; then
  cli=$(command -v glitchtip-cli 2>/dev/null || true)
  if [ -n "$cli" ] && [ -s "$cli" ] && [ -x "$cli" ]; then
    glitchtip-cli sourcemaps inject "$static" || echo "[sentry] debug id injection failed: stack traces will stay minified"
  else
    echo "[sentry] glitchtip-cli is not available: debug ids not injected, stack traces will stay minified (maps are still hidden)"
  fi
  mkdir -p "$private"
  (cd "$static" && find . \( -name '*.js' -o -name '*.map' \) -type f | tar -cf - -T -) | (cd "$private" && tar -xf -)
  echo "[sentry] source maps moved out of the public directory: $(find "$private" -name '*.map' -type f | wc -l | tr -d ' ') files"
  # Only the browser maps under .next/static are public; .next/server maps are not served, so they stay.
  find "$static" -name '*.map' -type f -delete
fi
