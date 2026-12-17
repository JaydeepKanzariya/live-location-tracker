# syntax=docker/dockerfile:1.7

# Static web build served directly by Caddy (never by Node, §5.2 & §5.4).

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS pruner
WORKDIR /app
RUN npm install -g turbo@2.11.13
COPY package.json package-lock.json turbo.json tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
RUN turbo prune @llt/web --docker

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS builder
WORKDIR /app
COPY --from=pruner /app/out/json/ ./
COPY --from=pruner /app/out/package-lock.json ./package-lock.json
RUN npm ci
COPY --from=pruner /app/out/full/ ./
COPY --from=pruner /app/packages/tsconfig ./packages/tsconfig
COPY tsconfig.base.json ./tsconfig.base.json
RUN ln -sfn ../../packages/tsconfig node_modules/@llt/tsconfig \
  && npm run build -w @llt/contracts \
  && npm run build -w @llt/web

FROM caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0 AS runner
ARG OCI_SOURCE=https://github.com/JaydeepKanzariya/live-location-tracker
ARG OCI_REVISION=unknown
LABEL org.opencontainers.image.source="${OCI_SOURCE}" \
      org.opencontainers.image.revision="${OCI_REVISION}" \
      org.opencontainers.image.title="live-location-tracker-caddy" \
      org.opencontainers.image.description="Caddy HTTPS reverse proxy and static Signal web app"

COPY --from=builder /app/apps/web/dist /srv/web
COPY infra/caddy/Caddyfile /etc/caddy/Caddyfile

# Caddy runs non-root when launched with uid 1000 / NET_BIND_SERVICE in Compose.
RUN chown -R 1000:1000 /srv/web /config /data
USER 1000:1000
EXPOSE 80 443
