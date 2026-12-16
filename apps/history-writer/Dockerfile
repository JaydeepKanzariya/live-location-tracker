# syntax=docker/dockerfile:1.7

FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS pruner
WORKDIR /app
RUN npm install -g turbo@2.11.13
COPY package.json package-lock.json turbo.json tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
RUN turbo prune @llt/history-writer --docker

FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS builder
WORKDIR /app
COPY --from=pruner /app/out/json/ ./
COPY --from=pruner /app/out/package-lock.json ./package-lock.json
RUN npm ci
COPY --from=pruner /app/out/full/ ./
COPY --from=pruner /app/packages/tsconfig ./packages/tsconfig
COPY tsconfig.base.json ./tsconfig.base.json
RUN ln -sfn ../../packages/tsconfig node_modules/@llt/tsconfig \
  && npm run build -w @llt/contracts \
  && npm run build -w @llt/observability \
  && npm run build -w @llt/config \
  && npm run build -w @llt/kafka \
  && npm run build -w @llt/history-writer

FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS prod-deps
WORKDIR /app
COPY --from=pruner /app/out/json/ ./
COPY --from=pruner /app/out/package-lock.json ./package-lock.json
RUN npm ci --omit=dev \
  && rm -rf node_modules/@mapbox/node-pre-gyp node_modules/@confluentinc/kafka-javascript/node_modules/tar node_modules/tar \
  && node -e "import('@confluentinc/kafka-javascript').then(() => console.log('kafka native ok'))"

FROM gcr.io/distroless/nodejs22-debian12:nonroot@sha256:13593b7570658e8477de39e2f4a1dd25db2f836d68a0ba771251572d23bb4f8e AS runner
ARG OCI_SOURCE=https://github.com/JaydeepKanzariya/live-location-tracker
ARG OCI_REVISION=unknown
LABEL org.opencontainers.image.source="${OCI_SOURCE}" \
      org.opencontainers.image.revision="${OCI_REVISION}" \
      org.opencontainers.image.title="live-location-tracker-history-writer" \
      org.opencontainers.image.description="Kafka to TimescaleDB batched history-writer and migrator"

WORKDIR /app
ENV NODE_ENV=production

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/package.json ./package.json
COPY --from=prod-deps /app/packages ./packages
COPY --from=prod-deps /app/apps/history-writer/package.json ./apps/history-writer/package.json
COPY --from=builder /app/packages/contracts/dist ./packages/contracts/dist
COPY --from=builder /app/packages/observability/dist ./packages/observability/dist
COPY --from=builder /app/packages/config/dist ./packages/config/dist
COPY --from=builder /app/packages/kafka/dist ./packages/kafka/dist
COPY --from=builder /app/apps/history-writer/dist ./apps/history-writer/dist
COPY --from=builder /app/apps/history-writer/drizzle ./apps/history-writer/drizzle

USER nonroot
EXPOSE 9465
# ENTRYPOINT is node directly so SIGTERM reaches PID 1 cleanly; CMD can be overridden by the
# one-shot db-migrate service to run `apps/history-writer/dist/db/migrate.js`.
ENTRYPOINT ["/nodejs/bin/node"]
CMD ["--import", "@llt/observability/sdk", "apps/history-writer/dist/index.js"]
