#!/bin/sh
# OBS2: run at container START of web (start.sh), in the background. Uploads the private source maps made by
# hide-sourcemaps.sh to GlitchTip with the runtime token, so the token is never in the image or the build log.
# Never fatal, never prints the token, prints exactly one line.
# Needs at runtime: SENTRY_AUTH_TOKEN, SENTRY_URL, SENTRY_ORG, SENTRY_PROJECT, SOURCE_COMMIT (the release the browser reports).
dir="${SOURCEMAPS_DIR:-apps/web/.sourcemaps/static}"
[ -d "$dir" ] || exit 0
if [ -z "$SENTRY_AUTH_TOKEN" ] || [ -z "$SENTRY_URL" ] || [ -z "$SENTRY_ORG" ] || [ -z "$SENTRY_PROJECT" ] || [ -z "$SOURCE_COMMIT" ]; then
  echo "[sentry] sourcemaps not uploaded: set SENTRY_AUTH_TOKEN, SENTRY_URL, SENTRY_ORG, SENTRY_PROJECT and SOURCE_COMMIT"
  exit 0
fi
cli=$(command -v glitchtip-cli 2>/dev/null)
# A build whose download failed leaves an empty, non-executable placeholder: that counts as not installed.
if [ -z "$cli" ] || [ ! -s "$cli" ] || [ ! -x "$cli" ]; then
  echo "[sentry] sourcemaps not uploaded: glitchtip-cli is not installed"
  exit 0
fi
n=$(find "$dir" -name '*.map' -type f | wc -l | tr -d ' ')
limit=""
command -v timeout >/dev/null 2>&1 && limit="timeout 300"
if out=$($limit glitchtip-cli sourcemaps upload "$dir" --release "$SOURCE_COMMIT" 2>&1); then
  echo "[sentry] sourcemaps uploaded $n files"
else
  echo "[sentry] sourcemaps upload failed: $(printf '%s' "$out" | tail -n 1 | awk '{ t = ENVIRON["SENTRY_AUTH_TOKEN"]; while (t != "" && (i = index($0, t)) > 0) $0 = substr($0, 1, i - 1) "<token>" substr($0, i + length(t)); print substr($0, 1, 200) }')"
fi
exit 0
