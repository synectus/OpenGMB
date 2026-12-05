# One image for web, mcp, worker and the migrate job; docker-compose.yml picks the command.
# Build context is the repository root:  docker build -f deploy/selfhost/Dockerfile .
# OBS2: GlitchTip's own CLI, only when the image is built with NEXT_PUBLIC_SENTRY_DSN (error tracking on). Without a DSN this stage
# downloads nothing and installs nothing (a build with no outside access, such as a self-host build, never contacts gitlab.com), and
# leaves an empty non-executable placeholder so the COPY lines below still work.
# v1.0.0 (released 2026-05-14) from the release's own asset links, https://gitlab.com/api/v4/projects/glitchtip%2Fglitchtip-cli/releases/v1.0.0
# (these are GitLab's tag-pinned release assets; there is no npm, crates.io binary or generic-package-registry build, and the npm
# package glitchtip-cli is a different tool), checked against a pinned sha256 for each architecture.
# Env vars (SENTRY_URL, SENTRY_AUTH_TOKEN, SENTRY_ORG, SENTRY_PROJECT) and `sourcemaps upload --release`: README at the v1.0.0 tag,
# https://gitlab.com/glitchtip/glitchtip-cli/-/blob/v1.0.0/README.md and https://glitchtip.com/documentation/cli
FROM node:22-slim AS glitchtip-cli
ARG NEXT_PUBLIC_SENTRY_DSN
# A download or checksum failure is not fatal: it prints a warning and leaves the empty non-executable placeholder, so the image
# still builds (source maps then stay private and are not uploaded). chmod +x only runs after the checksum passed.
RUN if [ -z "$NEXT_PUBLIC_SENTRY_DSN" ]; then : > /glitchtip-cli; exit 0; fi; \
  ( set -e; \
    apt-get update && apt-get install -y --no-install-recommends curl ca-certificates; \
    case "$(uname -m)" in \
      x86_64) arch=x86_64; sum=de1c035aa61931a6265d7b29b1614781dfee925466142a907508cb097082dfef ;; \
      aarch64) arch=arm64; sum=781b8ba3fefe10d1586fb03438f7f6cbfdceccdb70b7fac0ee23342476d9af3a ;; \
      *) echo "no glitchtip-cli build for $(uname -m)"; exit 1 ;; \
    esac; \
    curl -fsSL "https://gitlab.com/glitchtip/glitchtip-cli/-/jobs/artifacts/v1.0.0/raw/artifacts/glitchtip-cli-linux-${arch}?job=build-linux-${arch}" -o /tmp/glitchtip-cli.dl; \
    echo "${sum}  /tmp/glitchtip-cli.dl" | sha256sum -c -; \
    chmod +x /tmp/glitchtip-cli.dl; \
    mv /tmp/glitchtip-cli.dl /glitchtip-cli; \
    rm -rf /var/lib/apt/lists/* \
  ) || { echo "WARNING: glitchtip-cli download or checksum failed, source maps will not upload"; rm -f /tmp/glitchtip-cli.dl; : > /glitchtip-cli; chmod 644 /glitchtip-cli; }

FROM node:22-slim AS build
COPY --from=glitchtip-cli /glitchtip-cli /usr/local/bin/glitchtip-cli
RUN npm install -g pnpm@10.15.0
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile
# next build needs no database or secrets (the db and auth instances are created lazily).
# Optional error tracking (OBS1/OBS2). Without these the build is unchanged. NEXT_PUBLIC_SENTRY_DSN is inlined into the browser
# bundle and, when set, makes next build emit browser source maps. No token is needed here: hide-sourcemaps.sh injects debug ids,
# moves the maps out of the public .next/static into apps/web/.sourcemaps, and deletes the .map files under .next/static (server maps stay). The upload happens
# when the container starts (deploy/selfhost/upload-sourcemaps.sh), with the runtime SENTRY_AUTH_TOKEN.
ARG NEXT_PUBLIC_SENTRY_DSN
ARG SOURCE_COMMIT
RUN pnpm --filter @opengmb/web build \
  && sh deploy/selfhost/hide-sourcemaps.sh apps/web

# Runtime keeps the workspace as built: the node apps run from source with tsx, web with next start.
FROM node:22-slim AS runtime
# curl: platform health checks (the hosting platform runs curl/wget inside the container).
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@10.15.0
COPY --from=glitchtip-cli /glitchtip-cli /usr/local/bin/glitchtip-cli
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app /app
USER node
EXPOSE 3000 3100 3200
CMD ["sh", "deploy/selfhost/start.sh"]
