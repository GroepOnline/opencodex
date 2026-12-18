# syntax=docker/dockerfile:1.7

ARG BUN_VERSION=1.4.3
# Multi-arch manifest-list digest for oven/bun:1.4.3-slim; update with BUN_VERSION bumps
# (docker buildx imagetools inspect oven/bun:<version>-slim).
ARG BUN_IMAGE_DIGEST=sha256:14a223fa35747ec728bce300ef85888bc5f7958164d15bbba6a54b22b52a3288

FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION}-slim@${BUN_IMAGE_DIGEST} AS root-deps
WORKDIR /app
COPY package.json bun.lock ./
COPY scripts/prepare-hooks.mjs ./scripts/prepare-hooks.mjs
RUN bun install --frozen-lockfile

FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION}-slim@${BUN_IMAGE_DIGEST} AS gui-deps
WORKDIR /app/gui
COPY gui/package.json gui/bun.lock ./
RUN bun install --frozen-lockfile

FROM root-deps AS build
ARG VCS_REF=unknown
ENV OPENCODEX_GIT_SHA=${VCS_REF}
WORKDIR /app
COPY --from=gui-deps /app/gui/node_modules ./gui/node_modules
COPY . .
RUN bun run typecheck \
 && cd gui && bun run build \
 && cd .. && bun run prepare:package

FROM oven/bun:${BUN_VERSION}-slim@${BUN_IMAGE_DIGEST} AS prod-deps
WORKDIR /app
COPY package.json bun.lock ./
COPY scripts/prepare-hooks.mjs ./scripts/prepare-hooks.mjs
RUN bun install --production --frozen-lockfile \
 && rm -rf /root/.bun/install/cache /tmp/*

FROM oven/bun:${BUN_VERSION}-slim@${BUN_IMAGE_DIGEST} AS runtime
ARG VCS_REF=unknown
ARG VERSION=dev
ARG BUILD_DATE=unknown

LABEL org.opencontainers.image.title="OpenCodex" \
      org.opencontainers.image.description="Universal provider proxy for OpenAI Codex and Claude Code" \
      org.opencontainers.image.source="https://github.com/GroepOnline/opencodex" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.created="${BUILD_DATE}" \
      org.opencontainers.image.licenses="MIT"

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates tini \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /var/lib/opencodex /app/scripts \
 && chown -R bun:bun /var/lib/opencodex /app

WORKDIR /app
COPY --from=prod-deps --chown=bun:bun /app/node_modules ./node_modules
COPY --from=build --chown=bun:bun /app/package.json /app/bun.lock ./
COPY --from=build --chown=bun:bun /app/bin ./bin
COPY --from=build --chown=bun:bun /app/src ./src
COPY --from=build --chown=bun:bun /app/gui/dist ./gui/dist
COPY --from=build --chown=bun:bun /app/scripts/container-health.ts ./scripts/container-health.ts
COPY --from=build --chown=bun:bun --chmod=0555 /app/scripts/container-entrypoint.sh ./scripts/container-entrypoint.sh

ENV NODE_ENV=production \
    OPENCODEX_HOME=/var/lib/opencodex \
    OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR=/var/lib/opencodex/claude-desktop \
    OPENCODEX_BIND_HOST=0.0.0.0 \
    OPENCODEX_HEALTH_HOST=127.0.0.1 \
    OPENCODEX_HEALTH_PORT=10100 \
    OPENCODEX_GIT_SHA=${VCS_REF}

USER bun
VOLUME ["/var/lib/opencodex"]
EXPOSE 10100
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=4 \
  CMD ["bun", "scripts/container-health.ts"]

ENTRYPOINT ["/usr/bin/tini", "--", "/app/scripts/container-entrypoint.sh"]
CMD ["bun", "run", "src/cli/index.ts", "start", "--port", "10100"]
