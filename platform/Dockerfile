# syntax=docker/dockerfile:1
FROM node:22-bookworm AS build
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl unzip tar \
  && rm -rf /var/lib/apt/lists/*

# Workspace manifests first so npm ci caches dependencies.
COPY package.json package-lock.json ./
COPY tsconfig.base.json ./
COPY packages/core/package.json ./packages/core/
COPY packages/engines/package.json ./packages/engines/
COPY packages/ui/package.json ./packages/ui/
COPY apps/server/package.json ./apps/server/
COPY apps/desktop/package.json ./apps/desktop/
# The container only serves the control plane; skip Electron's runtime download.
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build:ui \
  && npm --workspace @coding-hub/server run build \
  && npm run build:server \
  && npm run fetch-engines -- --platform=linux

FROM node:22-bookworm-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl unzip \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /data \
  && chmod 700 /data
WORKDIR /app
COPY --from=build /app/apps/server/dist/server.cjs ./server.cjs
COPY --from=build /app/packages/ui/dist ./ui
COPY --from=build /app/engines ./engines

ENV NODE_ENV=production \
    PLATFORM_HOST=0.0.0.0 \
    PLATFORM_PORT=8480 \
    PLATFORM_UI_DIR=/app/ui \
    PLATFORM_ENGINES_DIR=/app/engines \
    PLATFORM_DATA_DIR=/data

VOLUME /data
EXPOSE 8480
HEALTHCHECK --interval=30s --timeout=8s --start-period=45s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8480/api/healthz || exit 1
CMD ["node", "/app/server.cjs"]
