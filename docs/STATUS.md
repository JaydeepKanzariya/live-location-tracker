# Live Location Tracker v1 — Status

## Where it stands (2026-12-25)
- **Development is complete.** v1 is live at `https://app.livetrack.dev`, running `main` at `f894bc8`; `/readyz` returned ready on 2026-12-25 and all 9 alert rules were healthy after the 2026-12-24 deploy.
- **Phase 5 (Ship): in progress.** The final README is written (the v0 prototype write-up moved to `docs/PROTOTYPE.md`). The demo video is recorded and linked in the README. Open: fresh-clone test and the iOS Safari check.
- **Peer test on the live site: passed (2026-12-25).** Two users, each in their own browser session, saw each other and one moving marker (`peer-1-grader1-view.png`, `peer-2-grader2-view.png`).
- **Not yet verified:** iOS Safari.
- Dependency updates merged after Phase 4: ESLint 10, Motion 15, `@testcontainers/postgresql` 12 and a minor/patch group (PRs #18, #19, #20, #22).

## Current Phase
- **Phase 0 (Foundations): DONE 2026-11-26.** Merged to `main`, CI green (run 45692142195, commit `6787cb6`).
- **Phase 1 (Auth + gateway): DONE 2026-12-01.** PR #1 merged to `main` (commit `68b83c1`). Real login as `alice` through Keycloak verified in a browser by the owner.
- **Phase 2 (Pipelines: history-writer, presence-projector, history API): DONE 2026-12-02.** Merged to `main` via PR #2 on 2026-12-02 (merge commit `ab3ce63`), CI green including `test:stack`.
- **Phase 2.1 (Hardening): DONE 2026-12-02.** Merged to `main` via PR #3 (commit `b7705f0`).
- **Phase 3 (Frontend): DONE 2026-12-04.** Merged to `main` via PR #4 (merge commit `ebdc20f`); PR CI green on all four jobs.
- **Phase 3.1 (Login page polish): DONE 2026-12-08.** Merged to `main` via PR #6 (merge commit `4365eae`); CI green on `main`.
- **Phase 3.2 (Whole-app UI polish, heartbeat worker, Keycloak theme, history playback): DONE 2026-12-09.** Brief: `docs/PHASE-3.2-UI-BRIEF.md`. PR 1 (Parts A + B) merged via PR #12 (merge commit `d483a0c`); PR 2 (Part C history playback scrubber + Part D 8 approved HUD/live-map polish items) merged via PR #13 (merge commit `f75b2d7`). CI green on `main` after both merges. e2e is now 8 tests, 24/24 at `--repeat-each=3`; initial JS 162.87 KB gzip.
- **Phase 4 (Production-grade): DONE and LIVE at `https://app.livetrack.dev` (2026-12-23).** Prompt: `docs/PHASE-4-BUILD-PROMPT.md`, merged to `main` (PR #15, follow-ups #25 to #29).
  - Code and local verification done 2026-12-17.
  - Reviewed 2026-12-17 (`docs/PHASE-4-REVIEW.md`). Fixed B1–B6 and S1–S12 (`3e3fb8e..d4193f6`), then resolved the PR #15 Trivy and CodeQL findings (`eaa2107..4516a4d`).
  - Owner infrastructure ready 2026-12-17: GCP VM (Ubuntu 24.04, static IP), domain `livetrack.dev` with `app.`/`auth.`/`grafana.` A records, GitHub `production` environment + 4 `SSH_*` secrets, ntfy alert topic, ArcGIS API key.
  - Deployed to the GCP VM through the `deploy` workflow; automatic rollback demonstrated (item 31); 1,000-socket load test, backup + restore test, external grades and uptime monitors done (see "Phase 4 live verification" below).
  - Next: see "Where it stands" above.
- Phase 3.1 details: Always-dark login scope, specular card rim and aura, staged entrance, simulated pipeline strip, canvas preview map with trails, dev-only demo hint. Verified: format, lint, typecheck 13/13, web unit 22/22, e2e 18/18 (`--repeat-each=3`), initial JS 162.84 KB gzip, axe 0 serious on 5 screens, zero `/socket.io` requests signed out. Screenshots in `docs/screenshots/login-ui/`.

---

## Phase 4 — Production-Grade (`phase-4/production`)

### Owner decisions confirmed
- **D1–D7:** All recommended defaults confirmed (4 vCPU / 16 GB Ubuntu 24.04 VM + separate load generator; `app.`/`auth.`/`grafana.` hostnames; Keycloak 26 production mode on Postgres; observability stack on same VM behind auth with memory limits; GHCR by git SHA + SBOM + cosign keyless signing; approval-gated GitHub Actions `deploy` workflow + manual `infra/deploy/deploy.sh`; 2 gateways + 1 history-writer + 2 presence-projectors).
- **Keycloak `/admin`:** Blocked publicly at Caddy (`403`); reachable only over SSH tunnel (`docs/RUNBOOK.md`).
- **Backups:** Nightly `pg_dump` to host directory outside Docker volumes (`/var/backups/live-location-tracker`) with SHA-256 checksums, 7-day retention (`BACKUP_RETENTION_DAYS=7`), and documented off-host sync.
- **VM deploy user & GitHub secrets:** Deploy directly as the VM's `llt` user (`SSH_USER=llt`; no separate `ops` user needed). `deploy.yml` uses `SSH_HOST`, `SSH_USER`, `SSH_PRIVATE_KEY`, and `SSH_KNOWN_HOSTS`; `docker login ghcr.io` is performed once on the VM.
- **Basemap tiles (Esri ArcGIS Location Platform):** Wired referrer-restricted ArcGIS Location Platform API key via runtime Caddy injection (`ARCGIS_API_KEY` in `.env.production` → `/runtime-config.js`, never baked into images) with `VITE_ARCGIS_API_KEY` (`apps/web/.env.local`) for local Vite dev. When present, `apps/web` switches from legacy `server.arcgisonline.com` to `static-map-tiles-api.arcgis.com` v1 (`arcgis/dark-gray` / `arcgis/light-gray`, 512 px tiles with `zoomOffset: -1` and Esri attribution); when unset (tests/CI/local fallback), legacy tiles remain active.

### What was built (local Steps 1–7)
1. **Multi-replica production fixes & Known Limits #6–#13 (`§5.11`):**
   - **#6 Pipelined socket-lease heartbeat:** `RedisGatewayPresenceStore.refreshSockets()` batches lease refreshes in chunks of 200 via Redis pipelines instead of sequential RTTs.
   - **#7 Mid-heartbeat disconnect race:** `socket-server.ts` awaits any in-flight heartbeat pass before `unregisterSocket` and immediately unregisters sockets that disconnected mid-pass.
   - **#8 Stale-sweep leader lock:** `RedisPresenceProjectionStore.acquireSweepLock` / `releaseSweepLock` (`SET NX PX` + compare-and-delete Lua) deduplicates stale sweeps across multiple `presence-projector` replicas with renewal and immediate release on `SIGTERM`.
   - **#9 Partition rebalance cache eviction:** Added `onPartitionsRevoked` hook to `EventBus` / `KafkaEventBus` (Confluent `rebalance_cb` + KafkaJS `REBALANCING` + `InMemoryEventBus.triggerPartitionsRevoked`); `HistoryWriter.evictPartitions()` evicts revoked partitions from `userState`.
   - **#10 Separate gateway Postgres pools:** `PostgresGatewayDatabase` routes `upsertUser` to `authPool` (`GATEWAY_AUTH_PG_POOL_MAX`, default `5`) and history REST routes to `historyPool` (`GATEWAY_HISTORY_PG_POOL_MAX`, default `10`).
   - **#11 Socket.IO Redis adapter (control events only):** Wired `@socket.io/redis-adapter` (using `ioredis.duplicate()`) in `apps/gateway/src/app.ts` for instant cross-pod `auth:expired` / logout; `Broadcaster` and `gateway.stop()` drain strictly use `io.local` so live location fan-out stays Kafka-only (Rule 1) and rolling deploys never disturb sockets on peer replicas. `gateway.stop()` made idempotent.
   - **#12 Dual-driver CI stack matrix:** Added `stack-tests` matrix (`[confluent, kafkajs]`) in `.github/workflows/ci.yml`.
   - **#13 Stable `INSTANCE_ID` + offset retention:** Production Compose pins `INSTANCE_ID=gateway-1` / `gateway-2` and broker `KAFKA_OFFSETS_RETENTION_MINUTES=1440` (24 h).
2. **OpenTelemetry tracing, Prometheus metrics & trace-correlated logs (`§5.6`):**
   - `@llt/observability/sdk` preload (`packages/observability/src/sdk.ts`) exporting OTLP/HTTP traces to OTel Collector (disabled when `OTEL_SDK_DISABLED=true`, in tests, or with empty endpoint; supports `OTEL_TRACES_SAMPLER` / `OTEL_TRACES_SAMPLER_ARG`).
   - Pino `mixin()` automatically injects active `trace_id` and `span_id` into JSON logs for Tempo -> Loki correlation while keeping coordinate/secret redaction intact.
   - `prom-client` metrics registries (`socket_connections`, `location_updates_total{result}`, `kafka_produce_duration_seconds`, `socket_emit_batch_size`, `location_e2e_latency_seconds`, `auth_callbacks_total{result}`, `events_consumed_total{group}`, `events_invalid_total{reason}`, `db_batch_duration_seconds`, `db_rows_inserted_total`, `history_downsampled_total`, `dlq_records_total{group}`, `presence_stale_emitted_total`, plus default `nodejs_eventloop_lag_seconds` / `p99`) exposed on dedicated internal `METRICS_PORT` (`9464`/`9465`/`9466`) alongside `/healthz`.
   - Spans wired across `gateway` (`socket location:update`, `redis dedupe`, `redis ratelimit`, `kafka.produce`, `kafka.consume`, `socket.emit location:batch`), `history-writer` (`kafka.consume` with batch **span links** + `db.insert`), and `presence-projector` (`kafka.consume` with batch **span links** + `redis.geoadd`). Privacy unit tests assert zero `lat`/`lng`/raw `sub` in span attributes or metric labels.
3. **Container images, Caddy & production Keycloak (`§5.2`, `§5.4`, `§5.5`):**
   - `.dockerignore` excluding prototype, `.env*`, docs, and tests.
   - Turbo-pruned multi-stage Dockerfiles (`apps/gateway/Dockerfile`, `apps/history-writer/Dockerfile`, `apps/presence-projector/Dockerfile`, `apps/simulator/Dockerfile`) targeting digest-pinned `gcr.io/distroless/nodejs22-debian13:nonroot` (librdkafka `2.16.0` loads cleanly; install-time-only `@mapbox/node-pre-gyp`/`tar` stripped before runtime stage), `ENTRYPOINT ["/nodejs/bin/node", ...]` so `SIGTERM` hits PID 1 directly, OCI labels.
   - `infra/caddy/Dockerfile` + `infra/caddy/Caddyfile`: builds `@llt/web` static assets (`sourcemap: false`), serves SPA with immutable hashed asset caching and `no-cache` HTML, proxies `/auth/*`, `/api/*`, `/socket.io/*` to `gateway-1` + `gateway-2` with `lb_policy cookie llt_gw_affinity` + active `/readyz` checks, blocks `/metrics` (`404`) and Keycloak `/admin` (`403`), enforces security headers + configurable CSP (`worker-src 'self'`, `static-map-tiles-api.arcgis.com` + legacy `server.arcgisonline.com`, `wss://{$APP_DOMAIN}`), and blocks Keycloak `/realms/master` (`403`).
   - `infra/keycloak/Dockerfile` + `tracker-realm.prod.template.json` + `render-prod-realm.sh`: bakes `infra/keycloak/themes/signal` **before** `kc.sh build` (`start --optimized`, theme caching on, Postgres DB, `loginTheme: signal`, single-locale `en`, `registrationAllowed: false`, brute-force protection, 12-char password policy, HTTPS-only redirect URIs).
4. **Standalone production Compose & observability stack (`§5.3`, `§5.7`):**
   - `infra/compose/docker-compose.prod.yml` (standalone; **only Caddy publishes 80/443**; memory limits totaling ~12.2 GB, log rotation, healthchecks, `no-new-privileges`, `cap_drop: [ALL]`, `read_only` + `tmpfs` where supported; Redis password + AOF; dedicated Keycloak Postgres DB via `infra/postgres/init-keycloak-db.sh`; Kafka `auto.create.topics.enable=false`, 6 partitions, 72 h retention, 24 h offset retention).
   - `infra/observability/*` (OTel Collector with memory_limiter/batch, Tempo 48 h retention, Prometheus 7 d / 5 GB retention, Loki 7 d retention, Grafana Alloy log shipper, Blackbox Exporter for TLS cert expiry) and `infra/grafana/*` (provisioned Prometheus/Tempo/Loki datasources with `trace_id` trace-to-logs link, 4 JSON dashboards: `live-overview`, `kafka`, `history-pipeline`, `host`, and 9 alert rules as code).
   - `.env.production.example` (complete, zero secrets) and updated `.env.example`.
5. **CI/CD, supply chain & operational tooling (`§5.1`, `§5.2`, `§5.8`, `§5.12`):**
   - `.github/workflows/ci.yml`: all Actions pinned to full 40-char commit SHAs, minimal per-job `permissions:`, `web-e2e` preserved on dev Compose (`retries: 0`), `stack-tests` matrix (`confluent` + `kafkajs`), `infra/ci/audit-prod-deps.mjs` production dependency audit gate, web bundle OTel-exclusion check, Buildx image matrix (6 services) with Trivy SARIF upload + fixable `CRITICAL` gate + SBOM/provenance + GHCR push by SHA + keyless cosign signing on `main`.
   - `.github/workflows/deploy.yml` (`workflow_dispatch`, protected `production` environment, `concurrency`, cosign verification, SSH rolling deploy + smoke test + automatic rollback), `.github/workflows/codeql.yml`, `.github/dependabot.yml` (grouped weekly), `SECURITY.md`, `.github/PULL_REQUEST_TEMPLATE.md`.
   - `infra/deploy/{deploy.sh,rollback.sh,smoke-test.mjs,backup-postgres.sh,restore-postgres.sh}`, `infra/loadtest/*` (Artillery + real-OIDC session provisioning + same-machine e2e latency probe), `docs/DEPLOY.md`, `docs/RUNBOOK.md`.

### Esri tile terms check (`§5.10`, Known limit #22)
- Inspected `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer?f=pjson` and Esri's Master License Agreement (`https://www.esri.com/en-us/legal/terms/full-master-agreement`) and item metadata (`https://goto.arcgisonline.com/maps/World_Dark_Gray_Base`) on 2026-12-17:
  - **Status:** The legacy raster `World_Dark_Gray_Base` / `World_Light_Gray_Base` tile endpoints are marked `"In mature support; no longer updated."`
  - **Terms & attribution:** Esri requires visible attribution (`Esri, HERE, Garmin, © OpenStreetMap contributors, and the GIS user community` — already displayed in Leaflet's attribution control) and prohibits bulk caching/scraping. Under Esri's current ArcGIS Location Platform / Developer Terms, public programmatic access is governed by an ArcGIS Developer account (free non-commercial Essentials tier for student demos) with a scoped API key.
  - **Resolution:** Switched authenticated basemap requests to Esri's ArcGIS Location Platform **Static Basemap Tiles v1** endpoint (`static-map-tiles-api.arcgis.com`, `arcgis/dark-gray` & `arcgis/light-gray`, `tileSize: 512`, `zoomOffset: -1`, `minZoom: 1`) with visible `"Powered by Esri"` attribution, using a referrer-restricted Public API key supplied at runtime via Caddy's `/runtime-config.js` (`ARCGIS_API_KEY` in `.env.production`, never committed or baked into GHCR images) or `VITE_ARCGIS_API_KEY` in gitignored `apps/web/.env.local` for local dev. Caddy CSP `img-src` allows both `https://static-map-tiles-api.arcgis.com` and the legacy `https://server.arcgisonline.com` fallback.

### Phase 4 review fixes (B1–B6, S1–S12, Minor items)
- **B1 (No host Node on VM):** `infra/keycloak/render-prod-realm.sh` and `infra/deploy/deploy.sh` (`smoke-test.mjs`) run inside the digest-pinned `node:22-bookworm-slim@sha256:be979e55...` container so the VM host never needs Node.js installed.
- **B2 (Full automatic rollback):** `deploy.sh` uses `set -Eeuo pipefail` with an `ERR` trap armed right after `compose pull`, routing any failure in `kafka-init`, `db-migrate`, `wait_healthy` (Keycloak, workers, `gateway-1`, `gateway-2`, Caddy), or `smoke-test.mjs` through a single rollback path (`rollback.sh` with `--no-rollback` and cleared `*_IMAGE_REF` overrides).
- **B3, B4, S6 (CI job names, permissions & publish gating):** Restored required job display names (`Lint, Typecheck, Build & Unit Tests` and `Gateway integration tests (Testcontainers + Compose)`), and split container CI into `image-scan` (PRs & `main`, `contents: read` + `security-events: write`) and `image-publish` (push to `main` only, `needs` all test + scan jobs, `packages: write` + `id-token: write`).
- **B5, S11 (Load-test auth, hold duration, isolation & cleanup):** `provision-users.mjs` mints N Artillery users into `sessions.csv` plus 2 dedicated probe users into `probe-sessions.json` (`e2e-probe.mjs` never overlaps Artillery). `scenario-steady.yml` & `scenario-spike.yml` bind cookies via `config.payload` + scenario-level `socketio:` (`forceNew: true` so every VU opens its own WebSocket; scenario-level avoids config-time template stripping), split sharers:viewers 1:9 as weighted scenarios, remove unused `socketio-v3`, hold 1,000 sockets concurrently for `605 s` (> 10 min), and ship `infra/loadtest/package-lock.json`. `cleanup-users.mjs` calls `DELETE /api/locations/history` + `POST /auth/logout` for every session before deleting Keycloak users and documents the single optional SQL cleanup for synthetic `users` rows.
- **B6 (TimescaleDB & Keycloak restore):** `restore-postgres.sh` stops `gateway-1`, `gateway-2`, `history-writer`, and `keycloak`; wraps `tracker` restore in `timescaledb_pre_restore()` / `timescaledb_post_restore()` + `ANALYZE`; recreates `keycloak` owned by `${KEYCLOAK_DB_USER}` and restores `--schema=public --no-comments` as `${KEYCLOAK_DB_USER}` (avoiding `COMMENT ON EXTENSION timescaledb` errors from `template1`), then verifies `keycloak_prod` read access before restarting services.
- **S1–S12 & Minor items:**
  - **S1:** Wrapped Socket.IO Redis adapter `pubClient.publish` (`wrapAdapterPubClient`) to log and resolve on transient Redis errors without crashing the gateway, added `unhandledRejection` logging in all 3 services, and added proving test `[S1]` (`apps/gateway/src/redis-adapter.test.ts`).
  - **S2:** `attachKafkaJsRevokeListener` evicts `previous minus next` on direct `GROUP_JOIN` without preceding `REBALANCING`; added proving test `[S2]` (`packages/kafka/src/kafka-config.test.ts`).
  - **S3:** Commented out `METRICS_PORT=9464` in `.env.example` so shared root `.env` preserves per-service defaults (`9464`/`9465`/`9466`).
  - **S4:** Replaced raw `err.message` in all OTel `span.setStatus` calls across `gateway`, `history-writer`, and `presence-projector` with fixed safe labels (`parse_error`, `schema_invalid`, `kafka_produce_error`, `batch_error`, `db_insert_error`, `redis_geoadd_error`); added `[S4]` proving privacy test (`apps/gateway/src/observability.test.ts`).
  - **S5:** Replaced package-name allowlist in `infra/ci/audit-prod-deps.mjs` with explicit `tar` GHSA IDs + `ALLOWLIST_REVIEW_BY = '2027-03-31'` expiration check.
  - **S7:** `deploy.yml` and `deploy.sh` extract each cosign-verified `sha256:` digest and deploy via immutable `@sha256:` `*_IMAGE_REF` overrides in `docker-compose.prod.yml` (persisted per SHA for rollback).
  - **S8:** Verified `quay.io/keycloak/keycloak:26.0.7` runs as `uid=1000(keycloak) gid=0(root)`; `render-prod-realm.sh` writes mode `600` when host uid is `1000`, or owner `1000:<host_gid>` mode `640` otherwise.
  - **S9:** Made `GRAFANA_ALERT_WEBHOOK_URL` required (`:?`) in `docker-compose.prod.yml`.
  - **S10:** Excluded `**/.env` and `**/.env.*` (plus loadtest session files) at all depths in `.dockerignore`.
  - **S12:** Blocked `/realms/master` and `/realms/master/*` (`403`) at Caddy and asserted `403` in `smoke-test.mjs`.
  - **Minor:** Replaced Caddy `|| exit 0` healthcheck with `nc -z 127.0.0.1 80 && nc -z 127.0.0.1 443`; dropped unused `443:443/udp` port (Caddyfile uses `h1 h2`); set backup retention default to `7` days; documented remaining operational tuning items in Known Limits below.
  - **Open question (`npm run v1:dev` hang on Windows):** Reproduced locally — `turbo 2.11.13` + `tsx watch 4.23.15` hangs on Windows for both `@llt/gateway` and `@llt/history-writer` (even with `--ui=stream --env-mode=loose`), whereas `npm run dev -w @llt/gateway` boots cleanly in ~18 s. Both `turbo.json` and `turbo`/`tsx` lockfile versions are identical to `main`, confirming this is a pre-existing `turbo` + `tsx watch` Windows interaction, not introduced by Phase 4.

### PR #15 CI fixes (Trivy fixable-CRITICAL gate & CodeQL)
- **CodeQL alerts (`eaa2107`):**
  - `packages/observability/src/sdk.ts`: replaced the trailing-slash regex `/\/+$/` in `buildOtlpTracesUrl` with a linear character loop stripping trailing `'/'`, and added unit tests covering a 100,000-slash input (`packages/observability/src/observability.test.ts`).
  - `packages/observability/src/metrics.ts`: confirmed the alert on `boundPort` is a false positive (numeric internal Prometheus listen port, never secret) and updated the log field to read strictly from `server.address().port` so the `process.env` taint chain is severed cleanly.
- **Node distroless base upgrade (`b8238af`):** `gcr.io/distroless/nodejs22-debian12:nonroot` upstream had not yet been rebuilt for `CVE-2026-31789`; switched `gateway`, `history-writer`, `presence-projector`, and `simulator` runtimes to digest-pinned `gcr.io/distroless/nodejs22-debian13:nonroot@sha256:985b7a19...` and refreshed `node:22-bookworm-slim@sha256:bb1bfa8e...` across the Dockerfiles, `infra/keycloak/render-prod-realm.sh`, and `infra/deploy/deploy.sh`. Verified `@confluentinc/kafka-javascript` loads cleanly inside `debian13`.
- **Caddy base upgrade (`719ec27`):** upgraded `infra/caddy/Dockerfile` to digest-pinned `caddy:2.11.9-alpine@sha256:003a9780...` (fixes OpenSSL `CVE-2026-31789` plus Go dependency CVEs in `smallstep/certificates`, `grpc`, and Go stdlib).
- **Keycloak 26.8.3 upgrade & readiness probe (`4516a4d`):** upgraded `infra/keycloak/Dockerfile` to digest-pinned `quay.io/keycloak/keycloak:26.8.3@sha256:d4b6ba7b...` and aligned `infra/compose/docker-compose.yml` to `26.8.3`. Updated the production Keycloak healthcheck in `infra/compose/docker-compose.prod.yml` to verify HTTP `200` on `/health/ready` (`['CMD', 'bash', '-c', '... [[ "$$status" == *" 200 "* ]]']`) because Keycloak 26.8.3 runs DB init and `--import-realm` asynchronously and returns HTTP `503` containing sub-checks with `"status":"UP"` until initialization finishes.

### Verified locally on 2026-12-17 (post-PR #15 CI fixes, Windows 11, Node v24.22.1, Docker 29.10.2)
- `npm run v1:format:check`: **clean** (`All matched files use Prettier code style!`).
- `npm run v1:lint`: **0 errors, 0 warnings**.
- `npm run v1:typecheck`: **13/13** tasks passed.
- `npm run v1:build`: **9/9** packages built cleanly; `@llt/web` initial JS gzip = **163.58 kB** (`index` `114.36 kB` + `leaflet` `49.22 kB`, under `200 KB` budget), `dist/runtime-config.js` emitted, **0** `@opentelemetry` references in `apps/web/dist`, **0** `.map` files (`sourcemap: false`).
- `npm run v1:test`: **262/262** unit tests passed (`gateway` 109 incl. `[S1]` & `[S4]`, `web` 44 incl. 5 `basemap.test.ts` tests, `config` 37, `contracts` 21, `history-writer` 21, `kafka` 13 incl. `[S2]`, `presence-projector` 10, `observability` 7 incl. 100k-slash OTLP URL test).
- `npm test` (v0 prototype): **14/14** passed.
- `node infra/ci/audit-prod-deps.mjs`: **passed** (0 blocking high/critical production advisories; 23 explicit `tar` GHSA/wrapper entries allowed with review-by `2027-03-31`).
- `test:integration` (real Docker Testcontainers):
  - `@llt/presence-projector`: **6/6** passed (incl. `[#8]` real-Redis two-projector leader lock + failover).
  - `@llt/history-writer`: **7/7** passed (real TimescaleDB + PostGIS).
  - `@llt/gateway`: **67/67** passed (incl. `[#6]` 1,000-socket pipelined vs sequential benchmark, `[#7]` mid-heartbeat disconnect race, `[#11]` two-gateway Socket.IO Redis adapter cross-pod logout + Rule 1 + rolling drain).
- `docker compose --env-file .env.production.example -f infra/compose/docker-compose.prod.yml config -q`: **exit 0**.
- Real Docker image builds & Trivy scan (`aquasec/trivy:0.58.2 image --severity CRITICAL --ignore-unfixed --exit-code 1`): all **6/6** images rebuilt cleanly and passed Trivy with **0 fixable CRITICAL** (`gateway`, `history-writer`, `presence-projector`, `simulator`, `caddy`, `keycloak`); verified `@confluentinc/kafka-javascript` native load in `distroless/nodejs22-debian13:nonroot`; `caddy validate --config /etc/caddy/Caddyfile` returned **`Valid configuration`**.
- Live Keycloak `26.8.3` production image verification (`start --optimized --import-realm` against real `timescale/timescaledb-ha:pg17` + `init-keycloak-db.sh` + rendered prod realm): HTTP `200` on `:9000/health/ready`, HTTP `200` on `/realms/tracker/.well-known/openid-configuration`, and login page verified `/login/signal/css/signal.css`, `#username`, `#password`, `#kc-login`, and `lang="en"`.
- `infra/compose/smoke-test.sh` against dev Compose (Keycloak `26.8.3`): **passed** (Kafka 4 topics, Keycloak `tracker` discovery, Redis PING, TimescaleDB+PostGIS, Kafka UI).
- `npm run test:stack -w @llt/gateway` (against Keycloak `26.8.3`):
  - `KAFKA_DRIVER=confluent`: **8/8** passed (`230.14 s`).
  - `KAFKA_DRIVER=kafkajs`: **8/8** passed (`141.06 s`).
- `npm run test:e2e` (against Keycloak `26.8.3` + `signal` theme, `retries: 0`): all **8/8** tests verified green (tests 3–8 passed in full run; tests 1–2 hit local Windows host paging timeout after completing assertions and passed cleanly on targeted re-run: `59.5 s` and `55.6 s`, incl. Keycloak `signal` theme CSS, 0 external requests, axe 0 serious/critical, and live logout).
- Real B5 + S11 20-user local loadtest proof & real B6 local restore proof: verified on 2026-12-17 (pre-base-image-bump, unchanged app/restore code).
- `gitleaks detect --source /repo --no-banner`: **0 leaks found**.

### Phase 4 live verification (updated 2026-12-25)
Done on `https://app.livetrack.dev`, with evidence in `docs/screenshots/phase-4/`:
- Live VM deploy through the `deploy` workflow, including a deliberate bad build that rolled back automatically (item 31; `rollback-*.png`).
- SSL Labs **A+** for `app.` and `auth.`; securityheaders **A+** for `app.` and the Keycloak login page (`ssllabs-*.png`, `securityheaders-*.png`). CSP is enforced with a clean console.
- Backup and a tested non-destructive restore on the VM, with a nightly cron (`docs/DEPLOY.md`, `docs/RUNBOOK.md`).
- External uptime checks: UptimeRobot monitors on `/readyz` and the Keycloak OIDC discovery URL, both Up at 100% (`uptimerobot-*.png`).
- 1,000-socket steady state, spike and 3 resilience drills from a separate generator (`docs/LOAD-TEST.md`).
- Four provisioned Grafana dashboards with live data (`grafana-1` to `grafana-4`), Grafana requires login (`grafana-5-login-required-not-anonymous.png`), a cross-service Tempo trace (`tempo-1-cross-service-trace.png`), the lag alert firing and resolving (`alert-1-history-writer-lag-fired-and-resolved.png`) and all 9 rules Normal after the SLO fix (`alert-2-all-rules-normal.png`).
- Android phone test (2026-12-23, live site, signed in as `alice`): signed-out screen, live sharing with the server echo `Confirmed` at 90 to 127 ms, the presence card with speed and GPS accuracy, history replay over TimescaleDB points with the dashed trail, and dark and light themes all work (`phone-android-*.png`). Exact coordinates are blacked out in the screenshots.
- Live peer test (2026-12-25, desktop Chrome, two separate sessions): `Axay Rider` ran the simulated movement loop; `Dhamo Rider` saw that marker move (16 km/h, "just now"), and each presence card listed the other as 1 peer. Server echo was `Confirmed` at 69 ms and 158 to 164 ms. Exact coordinates are blacked out (`peer-*.png`).

Still open:
- Tempo-to-Loki log link: every span carries a logs link that queries Loki by trace ID, but no healthy request emits a log line (the app logs only warnings and errors), so there is no screenshot of a trace that returns logs.
- Real phone test, remaining part: iOS Safari is not done yet. On Android the Keycloak page and the 60 s background test are not evidenced either (`§5.10`, checklist in `docs/DEPLOY.md`).
- UptimeRobot screenshots were retaken on 2026-12-25: both monitors Up for 2 days 20 hours, 100% over 24 h, 7 days and 30 days, 0 incidents. The monitors are only a few days old, so the 7-day and 30-day figures cover that period only.

### How to run and verify Phase 4
```bash
# 1. Local static, audit, build & unit gates
npm ci
node infra/ci/audit-prod-deps.mjs
npm run v1:format:check && npm run v1:lint && npm run v1:typecheck && npm run v1:build
npm run v1:test && npm test

# 2. Real-Docker integration, full-stack (both drivers), and Playwright e2e
npm run test:integration -w @llt/presence-projector
npm run test:integration -w @llt/history-writer
npm run test:integration -w @llt/gateway
npm run v1:infra:up && bash infra/compose/smoke-test.sh && npm run v1:db:migrate
KAFKA_DRIVER=confluent npm run test:stack -w @llt/gateway
KAFKA_DRIVER=kafkajs npm run test:stack -w @llt/gateway
npm run test:e2e
docker compose -f infra/compose/docker-compose.yml down -v

# 3. Validate production Compose & build container images locally
docker compose --env-file .env.production.example -f infra/compose/docker-compose.prod.yml config -q
docker build -f apps/gateway/Dockerfile -t llt-gateway:local .
docker build -f apps/history-writer/Dockerfile -t llt-history-writer:local .
docker build -f apps/presence-projector/Dockerfile -t llt-presence-projector:local .
docker build -f infra/caddy/Dockerfile -t llt-caddy:local .
docker build -f infra/keycloak/Dockerfile -t llt-keycloak:local .

# 4. Production VM deploy, rollback, backup/restore & load test (see docs/DEPLOY.md & docs/RUNBOOK.md)
bash infra/deploy/deploy.sh <40-char-sha>
bash infra/deploy/rollback.sh
bash infra/deploy/backup-postgres.sh
bash infra/deploy/restore-postgres.sh <backup-dir> --confirm
```

### Files that matter most (Phase 4)
- **Multi-replica & config:** `packages/config/src/index.ts`, `packages/kafka/src/event-bus.ts`, `packages/kafka/src/kafka-adapter.ts`, `apps/gateway/src/app.ts`, `apps/gateway/src/broadcaster.ts`, `apps/gateway/src/socket/socket-server.ts`, `apps/gateway/src/presence/presence-reader.ts`, `apps/gateway/src/db/postgres.ts`, `apps/history-writer/src/writer.ts`, `apps/presence-projector/src/presence-store.ts`, `apps/presence-projector/src/projector.ts`
- **Observability:** `packages/observability/src/{sdk.ts,otel.ts,metrics.ts,logger.ts,testing.ts}`, `apps/gateway/src/location/pipeline.ts`, `apps/gateway/src/observability.test.ts`
- **Containers, edge & Compose:** `.dockerignore`, `apps/{gateway,history-writer,presence-projector,simulator}/Dockerfile`, `infra/caddy/{Dockerfile,Caddyfile}`, `infra/keycloak/{Dockerfile,tracker-realm.prod.template.json,render-prod-realm.sh}`, `infra/compose/docker-compose.prod.yml`, `infra/postgres/init-keycloak-db.sh`, `.env.production.example`
- **Grafana & OTel stack:** `infra/observability/{otel-collector.yaml,tempo.yaml,prometheus.yml,loki.yaml,alloy.river,blackbox.yml}`, `infra/grafana/provisioning/**`, `infra/grafana/dashboards/{live-overview,kafka,history-pipeline,host}.json`
- **CI/CD, ops & loadtest:** `.github/workflows/{ci.yml,deploy.yml,codeql.yml}`, `.github/dependabot.yml`, `SECURITY.md`, `.github/PULL_REQUEST_TEMPLATE.md`, `infra/ci/audit-prod-deps.mjs`, `infra/deploy/*`, `infra/loadtest/*`, `docs/DEPLOY.md`, `docs/RUNBOOK.md`

---

## Phase 3.2 — PR 2: History Playback Scrubber & Whole-App HUD Polish (`phase-3.2b/playback-hud`)

### What was built
1. **Design spec first (`DESIGN.md`, `docs/plan/08-frontend.md` §12):**
   - Documented the solid docked history playback bar (never a fourth glass surface), per-theme glass specular rim tokens (`--specular`, `--rim-shade`), 2.5D marker inner depth, un-dimmed `LiveMap` Esri Reference label pane, `--bad-ink` token, and live-map hidden-tab animation pause before implementing code.
2. **Part C — History playback scrubber (`[F10][C-playback]`):**
   - **Pure timeline & idle-gap compression (`apps/web/src/lib/history-playback.ts`, `history-playback.test.ts`):** builds an in-memory playback timeline from the existing `GET /api/locations/history` GeoJSON `LineString` + `properties.timestamps` (zero backend or contract change; never cached in `localStorage`; never logs coordinates). Idle gaps `> 2 min` (`120,000 ms`) compress to `2 s` at `1×` (scaled by speed) and are surfaced honestly as hatched markers on the slider track plus an inline idle-gap indicator.
   - **Playback state machine (`apps/web/src/store/usePlaybackStore.ts`, `usePlaybackStore.test.ts`):** manages `idle | playing | paused | ended`, speeds `1× / 4× / 16× / 64×`, explicit `seekNonce` resync, and full cleanup. Never autoplays on open.
   - **Imperative Leaflet playhead & split trail (`apps/web/src/components/map/HistoryTrailLayer.tsx`):** draws the travelled portion solid (`var(--accent)`) and remaining portion dimmed dashed (`opacity: 0.32`), moving an imperative playhead marker via `requestAnimationFrame` (zero per-frame React state). Under `prefers-reduced-motion`, scrub snaps immediately and Play advances in discrete point-by-point steps.
   - **Lazy solid playback bar (`apps/web/src/components/hud/HistoryPlaybackBar.tsx`, `2.41 kB` gzip):** docked above `ActionDock`, right-aligned on desktop (verified zero overlap with `ActionDock`, `Re-center` pill, and Leaflet attribution) and embedded inside `MobileBottomSheet` on phones (`>= 44 px` touch targets). Full slider (`role="slider"`, `aria-valuetext`, Space/Left/Right/Home/End), `30m / 2h / 7d` window selector, `"Showing the most recent 1,000 points"` cap notice when `count === 1000`, `"Play history"` action in `CommandPalette`, follow-me camera suspend/restore, pause on `document.hidden`, and cleanup on toggle-off / `DELETE /api/locations/history` / sign-out.
3. **Part D — Whole-app HUD & live-map polish (8 approved items):**
   - **1. Legible dark-map labels & tile fade (`LiveMap.tsx`, `PreviewMap.tsx`):** moved `LiveMap`'s Esri Reference label layer into the shared un-dimmed `signal-labels` Leaflet `Pane` (`z-index: 250`, `pointer-events: none`) with smooth tile fade-in.
   - **2. Glass specular rim (`signal.css`):** added per-theme `--specular` top rim and `--rim-shade` inner edge to `.signal-glass` across the three glass islands (Status Island, Avatar Stack, Action Dock + Re-center pill), zero hard-coded white/black.
   - **3. 2.5D marker depth (`signal.css`):** added subtle offset ground shadow and top highlight strictly on inner `.signal-marker-self`, `.signal-marker-peer`, and `.signal-cluster-bubble` elements (never touching `.leaflet-marker-icon` or `.signal-marker-wrapper` transforms).
   - **4. Kafka echo heartbeat pulse (`StatusIsland.tsx`, `signal.css`):** brief pulse on `echo-status-pill` each time `lastConfirmedEventId` advances (static under reduced motion) and honest `"Paused · offline"` state while reconnecting/offline.
   - **5. Collapsible permission-denied card (`PresencePanelContent.tsx`):** wired `permissionCardDismissed` so the recovery card collapses to a single-line `"Location access is blocked · Show help"` chip and re-expands on demand.
   - **6. Four standalone hygiene fixes (one commit each):** (a) layered `:focus-visible` in `@layer base` so `SessionExpiredModal` and `MobileBottomSheet` shells honor `outline-none` without losing focus rings on interactive controls; (b) paused continuous live-map CSS animations via `data-tab-hidden="true"` when `document.hidden`; (c) raised phone HUD touch targets (`MobileBottomSheet` snap toggle, `StatusIsland` avatar button, peer row action buttons) to `>= 44 px`; (d) replaced hard-coded `#ffffff` on Confirm erase with `--bad-ink` and gated `bob / bob` in `"Copy login hint"` behind `import.meta.env.DEV`.
   - **7. Existing shortcut hints (`ActionDock.tsx`, `StatusIsland.tsx`):** platform-aware `Ctrl K` / `⌘K` `<kbd>` badge on the existing Command Palette shortcut only (no new global single-key shortcuts).
   - **8. Local command palette parser (`apps/web/src/lib/palette-commands.ts`, `palette-commands.test.ts`, `CommandPalette.tsx`):** client-only keyword + fuzzy matching for `"fly to <name>"`, `"show idle"`, `"follow me"`, `"toggle history"`, and `"play history"` (zero network/AI calls).

### Files that matter most (Phase 3.2 PR 2)
- **Part C:** `apps/web/src/lib/history-playback.ts`, `apps/web/src/lib/history-playback.test.ts`, `apps/web/src/store/usePlaybackStore.ts`, `apps/web/src/store/usePlaybackStore.test.ts`, `apps/web/src/components/hud/HistoryPlaybackBar.tsx`, `apps/web/src/components/map/HistoryTrailLayer.tsx`, `apps/web/src/api/history.ts`
- **Part D:** `apps/web/src/lib/palette-commands.ts`, `apps/web/src/lib/palette-commands.test.ts`, `apps/web/src/components/map/LiveMap.tsx`, `apps/web/src/components/map/PreviewMap.tsx`, `apps/web/src/components/AuthenticatedWorkspace.tsx`, `apps/web/src/components/hud/StatusIsland.tsx`, `apps/web/src/components/hud/ActionDock.tsx`, `apps/web/src/components/hud/PresencePanelContent.tsx`, `apps/web/src/components/hud/MobileBottomSheet.tsx`, `apps/web/src/components/hud/CommandPalette.tsx`, `apps/web/src/components/auth/SessionExpiredModal.tsx`, `apps/web/src/styles/signal.css`
- **Docs & screenshots:** `DESIGN.md`, `docs/plan/08-frontend.md`, `docs/screenshots/phase-3.2/*`

### Follow-up review fixes (`phase-3.2b/playback-hud`)
1. **Multi-day playback timestamps (`057f35b`):** added `trailSpansMultipleDays` / `PlaybackTimeline.spansMultipleDays` and updated `formatPlaybackTime(timeMs, includeDate)` (`apps/web/src/lib/history-playback.ts`) so trails spanning more than one local calendar day render date + 24-hour time (e.g. `Dec 7, 14:32:05`) across the playback bar (`currentTimeText`, start/end labels), slider `aria-valuetext`, playhead `data-playback-time`, and Start/Latest endpoint tooltips, while single-day trails remain time-only (`14:32:05`). Added deterministic single-day and multi-day unit tests (`history-playback.test.ts`).
2. **Command palette & menu `:focus-visible` rings (`8869b33`):** restored explicit `2px solid var(--accent)` (`outline-offset: 2px`) `:focus-visible` rings on `CommandPalette.tsx` (`<Command.Input>`) and `StatusIsland.tsx` (`DropdownMenu.Item`) after `2b1b6ee` moved `:focus-visible` into `@layer base`, while keeping container shells (`CommandPalette` dialog, `SessionExpiredModal` dialog, `MobileBottomSheet` drawer) ring-free. Verified in real Chrome (`158.0.8127.38`) across dark (`#ff7a45`) and light (`#c2410c`) themes with **0 serious/critical (0 total)** axe issues on the open command palette.
3. **1,000-point `64×` playback performance (`782ad11`):** benchmarked a 1,000-point multi-day trail at `64×` for 10 s in real Chrome (`158.0.8127.38`, Vite dev server). Before: `scriptTimeMs: 2695 ms`, `longestTaskMs: 174 ms` (`maxFrameDeltaMs: 198.5 ms`), `mainThreadBusyPct: 47.37%`. Replaced per-frame 1,000-vertex array rebuilds and `toLocaleString` formatter allocation with a static dimmed dashed full trail, 48-segment chunked travelled polylines (`HistoryTrailLayer.tsx`), zero-allocation `samplePlaybackState`, and module-cached `Intl.DateTimeFormat` instances (`history-playback.ts`). After: `scriptTimeMs: 1214 ms` (-55%), `longestTaskMs: 80 ms` (single play-toggle frame; 566/567 frames `< 33 ms`, `p95FrameDeltaMs: 18.6 ms`), `mainThreadBusyPct: 27.21%` (-43%).
4. **Earlier e2e failure check:** inspected the saved output from the pre-`73d00e3` run (`steps/487/output.txt`, 5/24 failed): runs 3, 11, and 19 were all three deterministic repeats of `[F3] permission denied` failing axe `label-content-name-mismatch` on the `Hide` button (fixed in `73d00e3`), while runs 1 and 2 timed out at 90 s on repeat 1 (traces overwritten by the later pass). Re-ran `npm run test:e2e -- --repeat-each=5` (no retries or timeout changes): **40/40 passed** (`10.3m`, 0 flakes).

### Verified locally on 2026-12-09 (PR 2 — Parts C + D + follow-up fixes)
- `npm run v1:format:check`: **clean** (`All matched files use Prettier code style!`).
- `npm run v1:lint`: **0 errors, 0 warnings**.
- `npm run v1:typecheck`: **13/13** tasks passed.
- `npm run v1:build`: **9/9** packages built cleanly; `@llt/web` initial JS gzip = **162.87 kB** (`index` `113.65 kB` + `leaflet` `49.22 kB`, **+0.00 kB** over PR 1; budget `200 KB`); lazy `HistoryPlaybackBar-*.js` = **2.44 kB** gzip; `CommandPalette-*.js` = **7.35 kB** gzip; `AuthenticatedWorkspace-*.js` = **69.58 kB** gzip; CSS = **15.42 kB** gzip.
- `npm run v1:test`: **244/244** unit tests passed (`@llt/web` **39/39** across 11 files, incl. 6 `[F10][C-playback]` tests and 3 `palette-commands` tests).
- `npm test` (v0 prototype): **14/14** passed.
- `npm run test:e2e -- --repeat-each=5`: **40/40** passed (`10.3m`, 0 flakes, retries 0); `npm run test:e2e -- --repeat-each=3`: **24/24** passed (`6.0m`, 0 flakes, retries 0).
- **Axe & layout audit:** **0 serious/critical** across `live-map-dark-desktop`, `live-map-light-desktop`, `command-palette-dark-open`, `command-palette-light-open`, `history-and-playback-desktop`, `playback-multiday-1000pt`, `live-map-phone-390px-dark`, `playback-phone-390px`, and `permission-denied`. Overlap check on 1280×800 desktop confirmed `overlapsDock: false`, `overlapsRecenter: false`, `overlapsAttr: false`.
- **10-second live-map performance trace (two users moving live via Kafka, Vite dev server):** `scriptTimeMs: 601 ms` / `10,000 ms`, `layoutTimeMs: 6 ms`, `mainThreadBusyPct: 9.29%` (~90.7% idle), 5 brief tasks `54–67 ms` (dev React/HMR overhead; max `67 ms`); hidden-tab check confirmed `data-tab-hidden="true"` sets `animationPlayState: "paused"` on `.signal-dot-breathe` and `.signal-radar-ring`.
- **Screenshots:** updated `after-07-command-palette-desktop.png` (focus-visible ring on search input) and added `after-13-playback-multiday.png` (multi-day playback bar with date + 1,000-point cap notice) in `docs/screenshots/phase-3.2/`.
- **Not verified:** real mobile devices (iOS Safari / Android Chrome), macOS Safari, and desktop Firefox were not run in this environment.

---

## Phase 3.2 — PR 1: Background-Tab Heartbeat & Themed Keycloak Login (`phase-3.2/ui-polish`)

### What was built
1. **Part A — Background-tab heartbeat fix (`[F3][#20]`):**
   - **Same-origin Web Worker timer (`apps/web/src/lib/heartbeat.worker.ts`, `apps/web/src/lib/worker-timer.ts`):** moves stationary heartbeat and trailing-send `setTimeout` scheduling into a dedicated module worker (`new Worker(new URL('./heartbeat.worker.ts', import.meta.url), { type: 'module' })`, `0.45 kB` asset, compatible with `worker-src 'self'`). The worker only posts `{ type: 'tick', kind, token }` messages; all geolocation and Socket.IO emission stays on the main thread (Rules 1 and 2 unchanged). Lazily spawned only when sharing starts, automatically falls back to main-thread `setTimeout` if `Worker` is unavailable or blocked by CSP/runtime error, and calls `.terminate()` on stop sharing, sign-out, session expiry, and unmount.
   - **Foreground return catch-up (`apps/web/src/lib/visibility-resume.ts`, `apps/web/src/lib/location-scheduler.ts`, `apps/web/src/hooks/useGeolocationStream.ts`, `apps/web/src/store/usePresenceStore.ts`):** listens to `visibilitychange` (to `visible`) and `pageshow` (`event.persisted`). If the socket dropped while hidden, waits for `onConnected` first (unified with `flushOnReconnect` so at most one catch-up message is ever sent). Restarts `watchPosition` and requests a fresh GPS fix (`getCurrentPosition`, `maximumAge: 0`, `5 s` timeout); sends the fresh fix if it arrives in time, otherwise falls back to one normal heartbeat (new `eventId`, `occurredAt = now`) only when a heartbeat is overdue. Never sends both for the same return, and sends nothing extra when not overdue.
   - **Honest UI copy (`apps/web/src/hooks/useGeolocationStream.ts`, `apps/web/src/components/hud/PresencePanelContent.tsx`):** tracks `lastAckedAt` (last `ok: true` server ack) and displays the non-blocking toast `"Sharing paused while the app was in the background, now live again"` **only** when a catch-up send is acknowledged (`ok: true`) and the gap since the previous acknowledged send exceeded `25 s` (`staleFadeMs`), never from hidden duration alone and never when a catch-up is rejected (`INVALID_PAYLOAD`). The permission explainer and mobile sharing status explicitly state (with icon + text, not colour alone) that on phones sharing runs only while the app stays open on screen because mobile browsers pause background tabs.
2. **Part B — Themed Keycloak login page (`signal` theme, zero `.ftl` overrides):**
   - **Theme (`infra/keycloak/themes/signal/login/`):** `theme.properties` sets `parent=keycloak.v2`, `meta=viewport==width=device-width,initial-scale=1 color-scheme==dark`, and `styles=css/signal.css`. Styled purely through CSS and `messages/messages_en.properties` with **zero `.ftl` template overrides** (keeping `#username`, `#password`, `#kc-login`, labels, password visibility toggle, and `aria-live` error alerts 100% native to Keycloak 26.0.7).
   - **Visuals & self-hosted fonts:** always-dark canvas (`#0A0B0D`) with restrained warm radial `--accent-rgb` aura (no map, no tile requests), solid `#101215` card with specular top rim, rim shade, layered shadow, and faint inline SVG grain matching `DESIGN.md` and Phase 3.1. Ships only the three `.woff2` files actually used (`geist-latin-wght-normal.woff2`, `geist-latin-ext-wght-normal.woff2`, `instrument-serif-latin-400-normal.woff2`) plus their OFL licenses (`LICENSE-geist.txt`, `LICENSE-instrument-serif.txt`) in `resources/fonts/`. Zero custom JS, zero external network requests, no demo credentials shown.
   - **Reachable pages styled:** Login, invalid credentials error, session/action expired alerts, logout confirmation (`logout-confirm.ftl`), error/info pages (`error.ftl`, `info.ftl`), and dev registration (`register.ftl`, currently enabled in `tracker-realm.json`).
   - **Allowed dev infra wiring outside `apps/web`:** set `"loginTheme": "signal"` plus single-locale `"internationalizationEnabled": true`, `"supportedLocales": ["en"]`, `"defaultLocale": "en"` in `infra/keycloak/tracker-realm.json` (so stock `keycloak.v2/login/template.ftl` emits `<html lang="en" dir="ltr">` without overriding `template.ftl` and without rendering a language selector), and split the Keycloak volumes in `infra/compose/docker-compose.yml` into `../keycloak/tracker-realm.json:/opt/keycloak/data/import/tracker-realm.json:ro` and `../keycloak/themes:/opt/keycloak/themes:ro`. Both local dev and CI (`web-e2e`, `gateway-integration`, `infra-smoke`) use this Compose file with zero `.github/workflows/ci.yml` changes. **Local dev note:** recreate the Keycloak container (`docker compose -f infra/compose/docker-compose.yml up -d --force-recreate keycloak`) after pulling so `--import-realm` runs.

### Phase 4 production hand-off (Keycloak theme & CSP)
- **Production realm & image:** Phase 4 builds a separate production realm and runs Keycloak with `start --optimized`. Production must:
  1. Set `"loginTheme": "signal"` (and `"internationalizationEnabled": true`, `"supportedLocales": ["en"]`, `"defaultLocale": "en"` so `<html lang="en">` stays valid with zero `.ftl` overrides) in the production realm JSON.
  2. Include `infra/keycloak/themes/signal` in the production Keycloak image or mount **before** running `kc.sh build` when `--optimized` is used.
  3. Keep theme caching **enabled** in production (`start-dev` disables caching only in local dev).
- **CSP compatibility:** `apps/web` loads zero new third-party origins. `heartbeat.worker.ts` is bundled as a same-origin module asset (`dist/assets/heartbeat.worker-*.js`) compatible with `worker-src 'self'`. The Keycloak theme loads only self-hosted fonts and PatternFly assets from Keycloak's own origin (0 external requests verified).

### Normal desktop Chrome hidden-tab verification (`Chrome/158.0.8127.38`, not Playwright)
Two normal desktop Chrome windows (Alice and Bob, zero throttling-disabling flags, CDP detached from Alice's tab after hiding it behind a second foreground tab; stationary GPS callback on Alice so timers and visibility remain 100% browser-native), observed for 420 s (7 min) via Redis `presence:lastseen` / `presence:sockets` and Bob's live DOM:

| Metric (420 s hidden) | Before (main-thread `setTimeout`) | After (dedicated Web Worker) |
|---|---|---|
| Socket.IO stayed connected | Yes (1 socket ID, 0 disconnects) | Yes (1 socket ID, 0 disconnects) |
| Total stationary heartbeats received | `10` | `27` |
| Send gaps before throttling (~0–77 s) | `15.52–16.01 s` | `15.00–15.19 s` |
| Send gaps past 1–7 min hidden | `53.00 s`, `59.99 s`, `60.05 s`, `59.95 s`, `60.00 s` (clamped ~1/min) | `14.99–15.31 s` (two transient spikes `19.64 s`, `22.57 s`; all `< 25 s`) |
| Max inter-send gap | **`60.05 s`** | **`22.57 s`** |
| Bob peer view (`Idle` fades / server drops) | **6 fades + 6 drops** (first fade `103.8 s`, first drop `108.9 s`) | **0 fades, 0 drops** (continuously Live for all 420 s) |
| Foreground return at `t = 420 s` | Fired 2.0 s later at `gap = 50.75 s` | `0` extra sends (last heartbeat was 5 s prior, not overdue; no false toast) |

**What cannot be fixed on the web:** iOS Safari and most mobile browsers suspend backgrounded tabs completely, stopping both page timers and Web Workers. When the user returns after > 25 s without an acknowledged send, the app catches up with a fresh GPS fix (or overdue heartbeat fallback) and shows an honest notice; the UI also informs mobile users upfront that sharing only runs while the app stays open on screen.

### Files that matter most (Phase 3.2 PR 1)
- **Part A:** `apps/web/src/lib/heartbeat.worker.ts`, `apps/web/src/lib/worker-timer.ts`, `apps/web/src/lib/visibility-resume.ts`, `apps/web/src/lib/visibility-resume.test.ts`, `apps/web/src/lib/location-scheduler.ts`, `apps/web/src/lib/location-scheduler.test.ts`, `apps/web/src/hooks/useGeolocationStream.ts`, `apps/web/src/store/usePresenceStore.ts`, `apps/web/src/components/hud/PresencePanelContent.tsx`, `apps/web/e2e/live-tracker.spec.ts`
- **Part B:** `infra/keycloak/themes/signal/login/theme.properties`, `infra/keycloak/themes/signal/login/messages/messages_en.properties`, `infra/keycloak/themes/signal/login/resources/css/signal.css`, `infra/keycloak/themes/signal/login/resources/fonts/*`, `infra/keycloak/tracker-realm.json`, `infra/compose/docker-compose.yml`, `docs/screenshots/phase-3.2/keycloak/*`

### Verified locally on 2026-12-08 (PR 1 — Parts A + B)
- `npm run v1:format:check`: **clean** (`All matched files use Prettier code style!`).
- `npm run v1:lint`: **0 errors, 0 warnings**.
- `npm run v1:typecheck`: **13/13** tasks passed.
- `npm run v1:build`: **9/9** packages built cleanly; `@llt/web` initial JS gzip = **162.87 kB** (`index` `113.65 kB` + `leaflet` `49.22 kB`, vs `162.84 kB` before; budget `200 KB`); new worker asset `heartbeat.worker-*.js` = `0.45 kB`.
- `npm run v1:test`: **235/235** unit tests passed (`gateway` 105, `config` 36, `web` 30 incl. 8 new `[F3][#20]` tests, `contracts` 21, `history-writer` 19, `kafka` 12, `presence-projector` 8, `observability` 4).
- `npm test` (v0 prototype): **14/14** passed.
- `infra/compose/smoke-test.sh`: **passed** (Kafka 4 topics, Keycloak `tracker` realm, Redis, Postgres extensions, Kafka UI).
- `npm run test:e2e -- --repeat-each=3`: **21/21** passed (`5.9m`, 0 flakes, retries 0), including `[F3][#20]` (zero workers/sockets signed out, visibilitychange catch-up via Kafka, worker termination on stop) and themed Keycloak axe + zero-external-requests assertions.
- **Keycloak theme audit:** axe **0 serious/critical (0 total)** across desktop login, invalid credentials, error page, 390 px login, and 390 px invalid credentials; 0 horizontal overflow at 390 px; **0 external network requests**; before/after screenshots saved in `docs/screenshots/phase-3.2/keycloak/`.
- **Not verified:** real mobile devices (iOS Safari / Android Chrome) and macOS Safari / desktop Firefox were not run in this environment.

---

## Phase 3 Frontend (merged via PR #4, `ebdc20f`)

### What was built
1. **Signal visual system (`apps/web/src/styles/signal.css`, `apps/web/src/components/`):**
   - Full dark/light token palette (`DESIGN.md`), self-hosted `@fontsource-variable/geist`, `@fontsource-variable/geist-mono`, and `@fontsource/instrument-serif` (zero Google Fonts / CDN requests at runtime).
   - Edge-to-edge `100dvh` Leaflet map with Esri World Dark Gray Canvas / Light Gray Canvas + Reference label overlays (isolated stacking context `z-0 isolate`), three floating glass islands (Status Island, Avatar Stack pill, Action Dock + Re-center pill), solid floating presence card (max `60dvh`), `vaul` phone bottom sheet (`< 768 px`, peek `96px` / half / full), `cmdk` `Ctrl/Cmd+K` command palette, `sonner` toasts, `lucide-react` icons, and View Transitions API theme toggle.
2. **Auth gate & token hygiene (`apps/web/src/api/auth.ts`, `apps/web/src/App.tsx`, `LoginOverlay.tsx`, `SessionExpiredModal.tsx`):**
   - Single `/auth/me` call on load (no polling, no window-focus refetch, `retry: false` on `401`/`403`/`429`) so anonymous traffic never exhausts the shared `/auth/*` IP rate-limit bucket (limit #16). Distinct `"Too many attempts"` UI on `429`.
   - Zero `/socket.io` connections while signed out; real error banners for `/?error=login_failed` and `/?error=login_expired`.
   - Direct navigation to `/auth/login?returnTo=<path>` for sign-in; plain HTML `<form method="POST" action="/auth/logout">` for sign-out (no `fetch`).
   - Gateway fix (`1e6ce54`, owner-approved): added `application/x-www-form-urlencoded` parser in `apps/gateway/src/auth/routes.ts` (+ proving unit test) so real browser `<form method="POST" action="/auth/logout">` submissions return `303 See Other` instead of Fastify `415 FST_ERR_CTP_INVALID_MEDIA_TYPE`. Review follow-up: the parser is now registered only inside an encapsulated scope around `/auth/logout` (body ignored, `bodyLimit: 1024`), so every other POST route still rejects form bodies with `415` (CSRF defence in depth); proven by the `[A7] the form-body parser is scoped to /auth/logout` unit test.
3. **Real-time state, socket client & imperative Leaflet layers (`apps/web/src/store/`, `apps/web/src/lib/`, `apps/web/src/components/map/`):**
   - Zustand `usePresenceStore` outside React reconciliation with Zod validation of every server event from `@llt/contracts`, client dedupe (`eventId`) and ordering (`receivedAt`), `presence:snapshot` full replace on reconnect, local-arrival-time stale fade (`25 s` -> grayscale 40% + `"Idle"` chip) and client removal (`35 s` backstop), own-echo confirmation + same-device latency pill + `10 s` `"Not confirmed"` warning.
   - `LocationSendScheduler`: server-driven `sendIntervalMs` / `minIntervalMs` / `heartbeatMs` from `session:ready.settings`, stationary heartbeat with new `eventId` + `occurredAt = now`, ack-code handling (`RATE_LIMITED` with `retryAfterMs`, `SESSION_EXPIRED`, `UNAVAILABLE`, `INVALID_PAYLOAD`).
   - `MarkerLayer`: imperative Leaflet markers, `requestAnimationFrame` ease-out glide (`prefers-reduced-motion` snaps immediately and hides radar pulse), shortest-angle heading cone, `supercluster` marker clustering at low zoom, accuracy circle, and `FollowCameraController` (`isProgrammaticMove` guard so manual pan/zoom always releases follow-me).
   - `HistoryTrailLayer` + `apps/web/src/api/history.ts`: TanStack Query fetch of `GET /api/locations/history` (draws dashed polyline once per toggle via `stroke-dashoffset`), empty/loading/error states, and `DELETE /api/locations/history` with confirmation.
   - Dev loop simulator (`createLoopSimulator`) seeded from the user's last known self position (`0 m` initial jump, `~4.7 m/s`, well under `300 m/s` plausibility cap).
4. **Workspace formatting fix (`43da118`, `7dc84b0`):**
   - Anchored `/src/`, `/public/`, `/test/`, `/scripts/` in `.prettierignore` (previously unanchored patterns caused Prettier to silently skip `apps/*/src` and `packages/*/src`), formatted all workspace sources in a standalone `style:` commit, and confirmed `npm run v1:format:check` passes cleanly.
5. **Screenshots:** All 13 required states captured against the live stack with real basemap tiles under `docs/screenshots/phase-3/` (`01-signed-out.png` through `13-phone-390px.png`).

---

## Phase 2.1 Hardening (on `phase-2.1/hardening`)

### Blocking code fixes (A1–A8)
| # | Issue | Fix | Proving test |
|---|---|---|---|
| **A1** | `DELETE /api/locations/history` passed `new Date(now())` (pod clock) into `deleteUserHistory`, bypassing `COALESCE($2, now())` | Removed the caller timestamp parameter from `GatewayDatabase.deleteUserHistory(userId)`; Postgres always stamps `users.erased_at = now()` and returns `{ deletedRows, erasedAt }` | `apps/gateway/src/history/routes.test.ts` (`[A1] DELETE never passes a pod-clock timestamp...`) + `gateway-postgres.integration.test.ts` (`SELECT now()` bracket) |
| **A2** | `HistoryWriter` advanced `userState` from `plan.keptUpdates` before DB erasure filtering and kept pre-erase `lastKept`, causing post-erase points within 30 s / 10 m to be downsampled away | `insertHistoryChunk` uses `RETURNING event_id` so `writeBatch` returns `insertedEventIds`; `HistoryWriter` advances `userState` only from actually inserted rows and drops cached state whenever `users.erased_at >= state.receivedAt` | `apps/history-writer/src/writer.test.ts` (`[A2]` 2 unit tests) + `history-writer.integration.test.ts` (`[A2] after DELETE, a nearby point within 30 s...`) |
| **A3** | Erasure did not clear Redis live presence or block lagging pre-erase events from being re-published to compacted `user-last-location` | Added `GatewayPresenceStore.clearPresence(userId, erasedAtMs)` (`CLEAR_PRESENCE_SCRIPT`) deleting `presence:user:<sub>`, `presence:geo`, `presence:lastseen` and writing `presence:offline:<sub>` (`120 s` TTL) at `erasedAt`; projector's `UPSERT_SCRIPT` drops lagging `receivedAt <= erasedAt` before republishing | `apps/gateway/src/history/routes.test.ts` (`[A3]`) + `gateway.integration.test.ts` (`[A3] ERASURE reaches live presence...`) + `presence-projector.integration.test.ts` (`[A3] real Redis: a lagging pre-erase location...`) |
| **A4** | `history-writer` Postgres pool only set `connectionTimeoutMillis`; hung queries stalled the partition forever | Added `DB_QUERY_TIMEOUT_MS` (`30_000`), `DB_STATEMENT_TIMEOUT_MS` (`25_000`), and `DB_LOCK_TIMEOUT_MS` (`10_000`) to `HistoryWriterEnvSchema` (validated `lock < statement < query`) and `buildHistoryWriterPoolConfig` | `packages/config/src/config.test.ts` (`[A4]`) + `apps/history-writer/src/db/pool.test.ts` (`[A4]`) + `apps/history-writer/src/writer.test.ts` (`[A4]` timeout errors classified transient -> pause/backoff/retry) |
| **A5** | A `sendToDlq` failure mid-chunk in `history-writer` redelivered the chunk and duplicated earlier poison records in DLQ | `HistoryWriter.sendToDlq` now retries failed DLQ publishes in place with exponential backoff + consumer heartbeats | `apps/history-writer/src/writer.test.ts` (`[A5] a DLQ publish failure mid-chunk retries in place...`) |
| **A6** | `sharing:stop` had no `isSharing` state check or rate limit, allowing silent sockets to spam `presence-events` | `socket-server.ts` checks and clears `isSharing` synchronously before awaiting and passes through a dedicated `RedisRateLimiter` (`rl:stop:`, 1/s, burst 3) | `apps/gateway/src/integration/gateway.integration.test.ts` (`[A6] SHARING STOP GUARD`: 100x silent -> 0 records; 2x sharing -> 1 record) |
| **A7** | `POST /auth/logout` returned JSON `{ redirectTo }` containing `id_token_hint=<raw id_token>`, exposing the token to browser JS (Rule #7) | Changed `POST /auth/logout` to respond with `303 See Other` + `Location: <end_session_endpoint>` and empty body (Origin check retained; Phase 3 frontend logs out via plain form POST) | `apps/gateway/src/auth/routes.test.ts` (`[A7]`) + `gateway.integration.test.ts` (`[F1][A7] LOGOUT`) + `stack.integration.test.ts` |
| **A8** | No HTTP rate limiting on `/auth/*` or `/api/locations/history`, and no per-IP limit on Socket.IO handshakes | Added Redis-backed `@fastify/rate-limit` on `/auth/*` (per IP for login/callback, per session/IP for me/logout) and `/api/locations/history` (per session/IP), plus a per-IP `RedisRateLimiter` (`rl:ws:`) in Socket.IO `io.use`; all limits configurable via `@llt/config` and `.env.example` | `packages/config/src/config.test.ts` (`[A8]`) + `apps/gateway/src/integration/gateway.integration.test.ts` (`[A8] HTTP & SOCKET RATE LIMITING`: 4th `/auth/login` -> 429 & no extra Redis key; 3rd handshake -> `rate_limited`) |
| **R3-1** | Gitleaks full-history CI scan flagged the published local-dev default `SESSION_ENCRYPTION_KEY` in `packages/config/src/index.ts` and `.env.example` | Added root `.gitleaks.toml` extending the default ruleset (`useDefault = true`) with a strict `condition = "AND"` allowlist matching only those two exact paths AND that exact dev placeholder value (rejected in production by `GatewayEnvSchema`) | `docker run --rm -v ... zricethezav/gitleaks:latest detect --source /repo --no-banner` (`34 commits scanned`, `0` leaks) + fake AWS key probe (`leaks found: 1`, deleted) |
| **R3-2** | Rate limits keyed on `req.ip` / `socket.handshake.address` would collapse all users into one proxy IP behind Caddy in Phase 4 | Added `TRUST_PROXY` (default `false`; accepts boolean, hop count, or IP/CIDR list) to `@llt/config` and `.env.example`, wired to `Fastify({ trustProxy })` and `clientIpFromHandshake` in `socket-server.ts`, plus a loud production startup warning if `TRUST_PROXY=false` | `packages/config/src/config.test.ts` (`[TRUST_PROXY]`) + `apps/gateway/src/integration/gateway.integration.test.ts` (`[TRUST_PROXY] HTTP rate limit` + `[TRUST_PROXY] Socket handshake rate limit`) |

### Smaller fixes (B1–B7) & Test gaps (C1–C4)
| # | Item | Change / Proof |
|---|---|---|
| **B1** | Wire `KAFKA_DLQ_TOPIC` through all apps | Wired `dlqTopic` into `HistoryWriter`, `PresenceProjector`, and `Broadcaster`; verified by `[B1]` unit tests in `writer.test.ts`, `projector.test.ts`, and `broadcaster.test.ts` |
| **B2** | Match `dev` scripts across apps | Added `--env-file-if-exists=../../.env` to `apps/gateway` and `apps/simulator` `dev` (and `simulator` `start`) scripts |
| **B3** | Guard `JSON.parse` in `RedisSessionStore.takePending` | Wrapped in `try/catch`, logs `WARN`, returns `null`; verified by `[B3]` in `session-store.integration.test.ts` |
| **B4** | Broadcaster ignores stale `presence.offline` / `presence.stale` | Tracks newest `lastSeenAt` per user, ignores offline/stale events older than `lastSeenAt`, and only deletes `pending` entries with `receivedAt <= eventTs`; verified by `[B4]` in `broadcaster.test.ts` |
| **B5** | Gitleaks secret scan in CI | Added `secrets-scan` job (`gitleaks/gitleaks-action@v2`) to `.github/workflows/ci.yml` |
| **B6** | Prettier format check in CI | Added `npm run v1:format:check` step to `.github/workflows/ci.yml` (verified passing locally) |
| **B7** | Assert Kafka topic configs in smoke test | Updated `infra/compose/smoke-test.sh` to run `kafka-topics.sh --describe` and assert partition counts, `retention.ms`, and `cleanup.policy=compact` (verified against live Compose stack) |
| **C1** | Requirement traceability | Tagged tests with `[F1]`, `[F2]`, `[F4]`, `[F5]`, `[F6]`, `[F7]`, `[F9]`, `[F10]` and added the traceability table below (F3 & F8 marked Phase 3) |
| **C2** | End-to-end F9 stale path | Added `[F9][C2] STALE PATH END TO END` in `phase2-outage.stack.integration.test.ts` (real Kafka + Redis + `presence-projector` + `Broadcaster` + Socket.IO) |
| **C3** | F4 server timings | Added `sendIntervalMs` (`LOCATION_SEND_INTERVAL_MS`, default `3_000`) to `SessionSettingsSchema` and verified `sendIntervalMs: 3000` & `minIntervalMs: 1000` in `[F4][C3]` (`gateway.integration.test.ts`) |
| **C4** | 30-day retention policy check | Added `[F10][C4]` in `history-writer.integration.test.ts` verifying `timescaledb_information.jobs` has `policy_retention` (`30 days`) on `location_history` |

---

## Requirement Traceability (docs/plan/01-requirements.md)

| ID | Requirement | Status | Automated test file(s) |
|---|---|---|---|
| **F1** | OIDC sign-in & sign-out (PKCE, BFF cookies, RP-initiated logout) | Done (Phase 1 + 2.1) | `apps/gateway/src/auth/oidc.test.ts`, `apps/gateway/src/auth/routes.test.ts`, `apps/gateway/src/integration/gateway.integration.test.ts` (`[F1][A7]`), `apps/gateway/src/integration/stack.integration.test.ts` |
| **F2** | Authenticated Socket.IO handshake & Origin check | Done (Phase 1) | `apps/gateway/src/http/origin.test.ts`, `apps/gateway/src/integration/gateway.integration.test.ts` (`[F2]`) |
| **F3** | Explicit Start/Stop sharing UI & permission states | **Done (Phase 3)** | `apps/web/src/lib/location-scheduler.test.ts`, `apps/web/src/lib/simulator.test.ts`, `apps/web/e2e/live-tracker.spec.ts` (`[F3]`) |
| **F4** | Server-driven client send/min/heartbeat intervals | Done (Phase 1 + 2.1) | `packages/config/src/config.test.ts`, `apps/gateway/src/integration/gateway.integration.test.ts` (`[F4][C3]`) |
| **F5** | Validation, dedupe, rate limiting, plausibility check | Done (Phase 1 + 2) | `apps/gateway/src/location/pipeline.test.ts`, `apps/gateway/src/location/plausibility.test.ts`, `apps/gateway/src/integration/gateway.integration.test.ts` (`[F5]`), `apps/gateway/src/integration/stack.integration.test.ts` |
| **F6** | Kafka-backed live fan-out across gateway pods | Done (Phase 1) | `apps/gateway/src/broadcaster.test.ts`, `apps/gateway/src/integration/gateway.integration.test.ts` (`[F6]`), `apps/gateway/src/integration/stack.integration.test.ts` |
| **F7** | Live presence snapshot, `sharing:stop`, disconnect grace | Done (Phase 2 + 2.1) | `apps/gateway/src/integration/gateway.integration.test.ts` (`[F7]`, `[A6]`) |
| **F8** | Live map rendering, smooth interpolation, follow-me camera | **Done (Phase 3)** | `apps/web/src/store/usePresenceStore.test.ts`, `apps/web/src/lib/follow-camera.test.ts`, `apps/web/src/lib/geo.test.ts`, `apps/web/src/lib/socket.test.ts`, `apps/web/e2e/live-tracker.spec.ts` (`[F3][F8]`) |
| **F9** | Stale detection (`30 s`) & `presence.stale` -> `user:offline` | Done (Phase 2 + 2.1) | `apps/presence-projector/src/projector.test.ts`, `apps/presence-projector/src/integration/presence-projector.integration.test.ts`, `apps/gateway/src/integration/phase2-outage.stack.integration.test.ts` (`[F9][C2]`) |
| **F10** | Durable downsampled history, GeoJSON API, 30-day retention, erasure | Done (Phase 2 + 2.1) | `apps/history-writer/src/planner.test.ts`, `apps/history-writer/src/writer.test.ts`, `apps/history-writer/src/integration/history-writer.integration.test.ts` (`[F10][C4]`, `[A2]`), `apps/gateway/src/history/routes.test.ts`, `apps/gateway/src/integration/gateway-postgres.integration.test.ts` (`[F10]`), `apps/gateway/src/integration/phase2-outage.stack.integration.test.ts` |

---

## Phase 2 Summary (merged via PR #2, `ab3ce63`)

### What was built
1. **`apps/history-writer` (consumer group `location-db-writer`):**
   - **Drizzle schema & migrations** (`src/db/schema.ts`, `drizzle/0000_init.sql`, `drizzle/0001_users_erased_at.sql`, `src/db/migrate.ts`): `timescaledb` + `postgis` extensions, `users` (including `erased_at`), `location_history` hypertable (`1 day` chunks, PK `(user_id, recorded_at, event_id)`, `(user_id, recorded_at DESC)` index, `2 day` compression, `30 day` retention), `user_last_location` + `GIST(geom)`. Applied via standalone `npm run v1:db:migrate`.
   - **Pure downsampling & collapse planner** (`src/planner.ts`): keeps a point if moved `>= 10 m` or `>= 30 s` elapsed; collapses `user_last_location` per user per batch; skips out-of-order older `receivedAt`.
   - **Transactional batch repository** (`src/repository.ts`): seeds per-user `lastKept`, inserts fallback `users` rows (`ON CONFLICT DO NOTHING`), takes `SELECT ... FOR SHARE` on affected `users` rows (`ORDER BY id`), re-checks `erased_at` inside `INSERT ... SELECT ... RETURNING event_id`, chunks inserts at `<= 1,000` rows, and guards `user_last_location` upserts with `WHERE EXCLUDED.recorded_at >= user_last_location.recorded_at`.
   - **Resilient consumer** (`src/writer.ts`): validates with `@llt/contracts`, retries DLQ publishes in place, isolates permanent SQLSTATE `21`/`22`/`23` errors per row to DLQ, bounds `userState` in a `BoundedLruMap` (`100,000` cap), advances state only from actually inserted `event_id`s, drops erased state, commits offsets strictly after DB `COMMIT`, and pauses + heartbeats during transient DB backoff (with pool `query_timeout` / `statement_timeout` / `lock_timeout`).
2. **`apps/presence-projector` (consumer group `presence-projector`):**
   - **Atomic Redis Lua presence store** (`src/presence-store.ts`): updates `presence:geo`, `presence:user:<sub>` (`35 s` TTL), and `presence:lastseen` only when `receivedAt >= current` and `receivedAt > offlineAt` tombstone (`presence:offline:<sub>`, `120 s` TTL).
   - **Projector consumer & publish-first sweep** (`src/projector.ts`): consumes `location-updates` and `presence-events` (`autoCommit: false`), resumes from `nextIndex` on sink retry, publishes compacted `user-last-location`, commits offsets strictly after writes, and runs the `5 s` stale sweep (`findStaleUsers` -> publish `presence.stale` -> `removeIfNotNewer`).
3. **Gateway Phase 2 & 2.1 additions (`apps/gateway`):**
   - **Plausibility check** (`src/location/plausibility.ts`, `src/location/pipeline.ts`): Haversine speed check (`<= 300 m/s`) against `loc:last:<sub>` (`60 s` TTL).
   - **Cluster-wide `presence:snapshot` & per-socket leases** (`src/presence/presence-reader.ts`, `src/socket/socket-server.ts`): serves non-stale `PresenceEntry[]` on connect; tracks live sockets in a per-user expiring Redis ZSET `presence:sockets:<sub>` (`60 s` lease TTL, refreshed every `20 s` by socket heartbeat; `unregisterSocket` runs only when registration succeeded); guards `sharing:stop` with synchronous `isSharing` check + `RedisRateLimiter`; handles `5 s` disconnect grace; rate-limits Socket.IO handshakes per IP (`rl:ws:`).
   - **Broadcaster `presence-events`** (`src/broadcaster.ts`): consumes `presence-events` alongside `location-updates`, maintains bounded `offlineTombstones` and `lastSeenAt` guards, and emits `user:offline`.
   - **Users upsert, 303 logout, HTTP rate limits & History REST API** (`src/db/postgres.ts`, `src/auth/routes.ts`, `src/history/routes.ts`): background `users` upsert raced against `500 ms` deadline; `POST /auth/logout` returns `303 See Other` + `Location` (no token in body); Redis-backed `@fastify/rate-limit` on `/auth/*` and `/api/locations/history`; owner-only `GET /api/locations/history` returning valid RFC 7946 GeoJSON (`geometry: null` for `< 2` points); Origin-checked `DELETE /api/locations/history` using PostgreSQL `now()` for `erased_at`, clearing Redis live presence + writing `presence:offline:<sub>` tombstone, clearing `loc:last:<sub>`, and publishing a `null` tombstone to `user-last-location`.

### Phase 2 review fixes (verified 2026-12-02 before merge)
| # | Review item | Fix | Proof / Test |
|---|---|---|---|
| **A1** | `claimStaleUsers` removed before publish | Read-only `findStaleUsers` -> publish per user -> `removeIfNotNewer` | `projector.test.ts` + `presence-projector.integration.test.ts` |
| **A2** | `upsertUser` awaited on `/auth/callback` | Background upsert raced against `500 ms` deadline + pool timeouts | `gateway.integration.test.ts` (`DB OUTAGE / HUNG AT LOGIN`) |
| **A3** | Lagged Kafka events re-inserted after delete | `users.erased_at` (`0001_users_erased_at.sql`) + `FOR SHARE` serialization | `history-writer.integration.test.ts` (`ERASURE MARKER`, `ERASURE RACE`) |
| **B1** | Invalid GeoJSON `LineString` for `< 2` points | `geometry: null` for `0` or `1` point | `history/routes.test.ts` + `gateway-postgres.integration.test.ts` |
| **B2** | Unused `placeholders` scratch code in `repository.ts` | Removed dead loop | `history-writer.integration.test.ts` (`7/7`) |
| **B3** | Unbounded `lastKept` / `seededUsers` maps | Single `BoundedLruMap` (`100,000` cap) | `writer.test.ts` |
| **B4** | Backoff loop lacked Kafka heartbeats | `BatchContext.heartbeat()` every `3 s`; `commitOffset` outside DB retry loop | `writer.test.ts` + `test:stack` on both drivers |
| **B5** | `skippedOutOfOrder` unaccumulated | Added `skippedOutOfOrderTotal` + debug log | `writer.test.ts` |
| **R2-1** | Permanent SQL errors retried forever | `isPermanentDbError` (SQLSTATE `21`/`22`/`23`) -> per-row DLQ isolation | `writer.test.ts` |
| **PR2-1** | Cross-topic race resurrected ghost markers | `presence:offline:<sub>` tombstone (`120 s` TTL) + `Broadcaster` tombstones | `projector.test.ts` + `presence-projector.integration.test.ts` + `broadcaster.test.ts` |
| **PR2-2** | Integer socket counter drifted on >1 h tabs / crashes | Per-user expiring Redis ZSET `presence:sockets:<sub>` (`60 s` lease / `20 s` heartbeat) | `gateway.integration.test.ts` (`SOCKET HEARTBEAT TTL`, `SOCKET FAILED REGISTER`) |
| **PR2-3** | Concurrent erase vs batch write race | `SELECT ... FOR SHARE`, `INSERT` source-query re-check, DB `now()` | `history-writer.integration.test.ts` (`ERASURE RACE`) |
| **PR2-4** | Schema index ASC vs migration DESC; `parseTimestamp`; `nextIndex` | `table.recordedAt.desc()`, ISO-8601 / `>= 12`-digit epoch ms, `nextIndex` resume | `history/routes.test.ts` + `projector.test.ts` |

---

## Files That Matter Most (Phases 1, 2 & 2.1)
- **Contracts & config:** `packages/contracts/src/events.ts`, `packages/contracts/src/socket.ts`, `packages/contracts/src/geo.ts`, `packages/config/src/index.ts`, `packages/kafka/src/event-bus.ts`, `packages/kafka/src/kafka-adapter.ts`
- **Gateway:** `apps/gateway/src/app.ts`, `apps/gateway/src/auth/routes.ts`, `apps/gateway/src/session/session-store.ts`, `apps/gateway/src/socket/socket-server.ts`, `apps/gateway/src/location/pipeline.ts`, `apps/gateway/src/location/plausibility.ts`, `apps/gateway/src/presence/presence-reader.ts`, `apps/gateway/src/broadcaster.ts`, `apps/gateway/src/db/postgres.ts`, `apps/gateway/src/history/routes.ts`
- **History writer:** `apps/history-writer/src/db/schema.ts`, `apps/history-writer/src/db/pool.ts`, `apps/history-writer/drizzle/0000_init.sql`, `apps/history-writer/drizzle/0001_users_erased_at.sql`, `apps/history-writer/src/planner.ts`, `apps/history-writer/src/repository.ts`, `apps/history-writer/src/writer.ts`
- **Presence projector:** `apps/presence-projector/src/presence-store.ts`, `apps/presence-projector/src/projector.ts`
- **Frontend (Phase 3):** `apps/web/vite.config.ts`, `apps/web/src/App.tsx`, `apps/web/src/styles/signal.css`, `apps/web/src/api/auth.ts`, `apps/web/src/api/history.ts`, `apps/web/src/store/usePresenceStore.ts`, `apps/web/src/lib/socket.ts`, `apps/web/src/lib/location-scheduler.ts`, `apps/web/src/lib/follow-camera.ts`, `apps/web/src/lib/simulator.ts`, `apps/web/src/hooks/useSocketBridge.ts`, `apps/web/src/hooks/useGeolocationStream.ts`, `apps/web/src/components/AuthenticatedWorkspace.tsx`, `apps/web/src/components/map/LiveMap.tsx`, `apps/web/src/components/map/PreviewMap.tsx`, `apps/web/src/components/map/MarkerLayer.tsx`, `apps/web/src/components/map/HistoryTrailLayer.tsx`, `apps/web/src/components/hud/StatusIsland.tsx`, `apps/web/src/components/hud/AvatarStackPanel.tsx`, `apps/web/src/components/hud/PresencePanelContent.tsx`, `apps/web/src/components/hud/ActionDock.tsx`, `apps/web/src/components/hud/MobileBottomSheet.tsx`, `apps/web/src/components/hud/CommandPalette.tsx`, `apps/web/playwright.config.ts`, `apps/web/e2e/global-setup.ts`, `apps/web/e2e/helpers.ts`, `apps/web/e2e/live-tracker.spec.ts`
- **Infra & CI:** `infra/compose/docker-compose.yml`, `infra/compose/smoke-test.sh`, `.github/workflows/ci.yml`, `.gitleaks.toml`, `.prettierignore`

---

## How to Run and Verify
```bash
npm install
npm run v1:build && npm run v1:typecheck && npm run v1:lint && npm run v1:format:check
npm run v1:test                                                 # 203 unit tests across all packages (no Docker)
npm run test:integration -w @llt/history-writer                 # Testcontainers: TimescaleDB + PostGIS (7 tests)
npm run test:integration -w @llt/presence-projector             # Testcontainers: Redis 7 (5 tests)
npm run test:integration -w @llt/gateway                        # Testcontainers: Redis 7 + TimescaleDB (64 tests)
npm run v1:infra:up
"C:/Program Files/Git/bin/bash.exe" infra/compose/smoke-test.sh # (in Git Bash: npm run v1:infra:smoke)
npm run v1:db:migrate                                           # one-shot Drizzle migration (Timescale + PostGIS)
npm run test:stack -w @llt/gateway                              # real Keycloak + Kafka + workers + 60s DB outage + F9 stale (8 tests, confluent)
KAFKA_DRIVER=kafkajs npm run test:stack -w @llt/gateway         # same 8 stack tests on KafkaJS fallback driver
npm test                                                        # untouched v0 prototype safety net (14 tests)
```

### How to Run and Verify Phase 3 (Frontend + Real-Stack E2E)
```bash
npm install
npm run v1:format:check                                         # Prettier across all apps/*/src & packages/*/src
npm run v1:lint                                                 # ESLint (0 errors, 0 warnings)
npm run v1:typecheck                                            # TypeScript strict across all workspaces
npm run v1:build                                                # Production build (initial web JS gzip ~160.7 KB < 200 KB)
npm run v1:test                                                 # 222 unit tests across all packages (incl. 18 in @llt/web)
npm test                                                        # untouched v0 prototype safety net (14/14)
npm run test:integration -w @llt/gateway                        # Testcontainers Redis + TimescaleDB (64/64)
npm run v1:infra:up                                             # Kafka, Redis, TimescaleDB, Keycloak
npm run v1:db:migrate                                           # apply Timescale + PostGIS migrations
npm run test:e2e                                                # 6 real-stack Playwright tests via Vite :5173 proxy
npm run test:e2e -- --repeat-each=3                             # 18-run flake verification
```

### Verified locally on 2026-12-03 (Windows 11, Node v24.22.1, Docker 29.9.3)
- `npm run v1:format:check`: **clean** (`All matched files use Prettier code style!` — now covers `apps/*/src` & `packages/*/src`).
- `npm run v1:lint`: **0 errors, 0 warnings**.
- `npm run v1:typecheck`: **13/13** tasks passed (`50.29s`).
- `npm run v1:build`: **9/9** packages built cleanly (`43.56s`); `@llt/web` initial JS gzip = **160.67 kB** (`index` `111.89 kB` + `leaflet` `48.78 kB`, under `200 KB` budget); CSS `13.80 kB` gzip.
- `npm run v1:test`: **222/222** unit tests passed (`gateway` 104, `config` 36, `contracts` 21, `history-writer` 19, `web` 18, `kafka` 12, `presence-projector` 8, `observability` 4).
- `npm test` (v0 prototype): **14/14** passed (`4.09s`).
- `npm run test:integration -w @llt/gateway`: **64/64** passed across 3 files (`58.37s`).
- `npm run test:e2e`: **6/6** passed (`1.9m` final run after visual/basemap/mobile-sheet fixes; 0 serious/critical axe issues on signed-out, live map, and permission-denied screens).
- `npm run test:e2e -- --repeat-each=3`: **18/18** passed (`7.1m`, 0 flakes).

### Verified locally on 2026-12-02 (Phase 2.1 baseline)
- `npm run v1:build`: **9/9** packages built cleanly.
- `npm run v1:typecheck`: **13/13** tasks passed.
- `npm run v1:lint`: **0 errors, 0 warnings**.
- `npm run v1:format:check`: **clean** (`All matched files use Prettier code style!`).
- `npm run v1:test`: **203/203** unit tests passed (`gateway` 103, `config` 36, `contracts` 21, `history-writer` 19, `kafka` 12, `presence-projector` 8, `observability` 4).
- `test:integration`:
  - `@llt/history-writer`: **7/7** passed (`39.73 s`, real `timescale/timescaledb-ha:pg17`).
  - `@llt/presence-projector`: **5/5** passed (`11.66 s`, real `redis:7-alpine`).
  - `@llt/gateway`: **64/64** passed across 3 files (real Redis + real TimescaleDB).
- `infra/compose/smoke-test.sh`: passed (all 4 topics verified with partitions, retention, and compaction).
- `npm run v1:db:migrate`: exited `0` (`database migrations applied`).
- `npm run test:stack -w @llt/gateway`:
  - `KAFKA_DRIVER=confluent`: **8/8** passed (`133.18 s`).
  - `KAFKA_DRIVER=kafkajs`: **8/8** passed (`131.23 s`).
- `gitleaks detect --source /repo --no-banner` (via `zricethezav/gitleaks:latest`): `34 commits scanned`, **0 leaks**; fake AWS key probe caught (`leaks found: 1`), then deleted.

---

## Known Limits
1. **Plausibility check (concurrent updates):** Two concurrent updates from the same user can both read and compare against the same previous `loc:last:<sub>` position before either writes the new one, allowing a near-then-far pair sent simultaneously to bypass the speed check.
2. **Plausibility check (outlier first fix):** If a user's initial accepted GPS fix is an inaccurate outlier, legitimate nearby fixes are rejected as `> 300 m/s` until `loc:last:<sub>` expires (up to `60 s`) or time catches up with the implied distance.
3. **Plausibility check (fail-open on Redis read error):** If reading `loc:last:<sub>` from Redis throws, the pipeline logs at `WARN` and fails open (accepts the update as if there were no previous fix).
4. **Right-to-erasure (`DELETE /api/locations/history`):** `users.erased_at` (stamped with PostgreSQL `now()` and serialized via `FOR SHARE` / `FOR UPDATE` locks) prevents `history-writer` from re-inserting pre-delete events still in Kafka lag, and `clearPresence` writes `presence:offline:<sub>` (`120 s` TTL) + deletes Redis live presence; however: (a) if the user stays actively sharing after deleting, subsequent updates (`receivedAt > erased_at`) insert new rows; (b) pre-delete records on `location-updates` remain in Kafka broker log segments until topic retention (`24 h` dev / `72 h` prod) expires; and (c) `receivedAt` is stamped on the ingesting gateway pod's clock while `erased_at` uses the Postgres clock, so pod-vs-DB clock skew can affect events right on the delete boundary (consistent across pods, but not eliminated).
5. **Stale sweep race (`presence.stale`):** `presence-projector` publishes `presence.stale` between `findStaleUsers` and `removeIfNotNewer`. If a user sends a fresh location update in that narrow instant, `removeIfNotNewer` sees the newer `receivedAt` and skips the Redis removal, while connected clients briefly receive a `user:offline` event that the new location update immediately corrects.
6. **~~Socket lease heartbeat scaling (`gateway`)~~ RESOLVED in Phase 4** — see "Resolved in Phase 4" below.
7. **~~Mid-heartbeat disconnect race (`gateway`)~~ RESOLVED in Phase 4** — see "Resolved in Phase 4" below.
8. **~~Multi-replica stale sweep deduplication (`presence-projector`)~~ RESOLVED in Phase 4** — see "Resolved in Phase 4" below.
9. **~~Partition rebalance cache (`history-writer`)~~ RESOLVED in Phase 4** — see "Resolved in Phase 4" below.
10. **~~History REST pool (`gateway`)~~ RESOLVED in Phase 4** — see "Resolved in Phase 4" below.
11. **~~No Socket.IO Redis adapter (`gateway`)~~ RESOLVED in Phase 4** — see "Resolved in Phase 4" below.
12. **~~`test:stack` CI driver coverage~~ RESOLVED in Phase 4** — see "Resolved in Phase 4" below.
13. **~~Hostname-based `INSTANCE_ID` & orphan broadcaster groups~~ RESOLVED in Phase 4** — see "Resolved in Phase 4" below.
14. **KafkaJS fallback assignment strategy:** The pure-JS `kafkajs` fallback driver does not use `cooperative-sticky` partition assignment (the default `confluent` driver does).
15. **In-process replay crash simulation:** The Phase 2 replay integration test injects `SimulatedCrashError` in-process between DB `COMMIT` and Kafka `commitOffset` rather than sending `SIGKILL` to an external child process.
16. **Shared anonymous auth rate-limit bucket (`gateway`):** Anonymous `/auth/login`, `/auth/callback`, and unauthenticated `/auth/me` share one per-IP bucket (`rl:http:auth:ip:<ip>`), so a frontend polling `/auth/me` while signed out eats the login budget. Revisit in Phase 3.
17. **Best-effort live-presence cleanup on erasure (`gateway`):** If `clearPresence` or `plausibility.clearLast` fails during `DELETE /api/locations/history`, the route still returns `200` and logs at `WARN`. The Postgres delete (`users.erased_at`) is authoritative; live-presence cleanup is best-effort and the `120 s` tombstone TTL bounds exposure.
18. **Broadcaster B4 guard under gateway pod clock skew:** Because `Broadcaster` drops `presence.offline` / `presence.stale` events older than the newest location `receivedAt` seen for a user, clock skew between gateway pods can cause a real `presence.offline` to be ignored (the `30 s` stale sweep still clears the marker).
19. **Extra per-batch erasure lookup (`history-writer`):** `HistoryWriter.loadLastKeptForBatch` runs one extra `SELECT id, erased_at FROM users WHERE id = ANY(...)` query (`getErasedAtForUsers`) per batch to detect erased users before planning.
20. **~~Hidden-tab browser timer throttling (`web`)~~ RESOLVED in Phase 3.2 (PR 1, 2026-12-08):** Stationary heartbeat and trailing-send timers now run in a dedicated same-origin Web Worker (`heartbeat.worker.ts`) with main-thread fallback, plus `visibilitychange` / `pageshow` fresh-fix-first catch-up and an honest `> 25 s` acknowledged-gap recovery notice. Verified in normal desktop Chrome (`Chrome/158.0.8127.38`) over 420 s hidden: max gap dropped from `60.05 s` (6 fades / 6 drops) to `22.57 s` (0 fades / 0 drops). **Caveat:** iOS Safari and most mobile browsers suspend backgrounded tabs entirely (no JS or Worker runs); the web UI states upfront that mobile sharing runs only while the app is open on screen and catches up on return.
21. **~~Playwright `test:e2e` not wired into CI~~ RESOLVED 2026-12-08:** the `web-e2e` job in `.github/workflows/ci.yml` builds, starts the Compose stack, migrates and runs `npm run test:e2e` (Chromium cached per Playwright version, traces/screenshots/process logs uploaded on failure, `retries: 0`). Added before Phase 3.2 so its PRs are checked against the real stack. Note: Playwright's Chromium runs with background-timer throttling disabled, so e2e cannot reproduce hidden-tab throttling (Known limit #20).
22. **Esri basemap native zoom ceiling (`web`):** Esri World Dark/Light Gray Canvas tiles have native resolution up to zoom `16` (`maxNativeZoom: 16`, upscaled smoothly up to `maxZoom: 20`). High zoom levels (`17`–`20`) upscale the z16 tiles rather than fetching higher-resolution rasters.
23. **Vite dev WebSocket proxy `ECONNABORTED` log noise:** When a browser tab closes or navigates away (e.g. during RP-initiated logout), Vite's dev-server WS proxy logs `ws proxy error: Error: write ECONNABORTED`. Benign in local dev; production Phase 4 uses Caddy as the reverse proxy.
24. **Anonymous `/auth/me` rate-limit bucket (#16):** Resolved on the client by calling `/auth/me` strictly once on load (no polling, no focus refetch, no retry on 401/403/429) and rendering a dedicated `"Too many attempts"` card on `429`. Splitting unauthenticated `/auth/me` from `/auth/login` on the gateway remains optional if shared NATs ever hit 30 loads/min.
25. **Plausibility rejection after long travel while desktop tab is hidden (`web` + `gateway`):** Because the Part A Web Worker keeps heartbeating the last known coordinates every `15 s` while a desktop tab is hidden, each accepted heartbeat refreshes `loc:last:<sub>` (`60 s` TTL) with the old position and a fresh server `receivedAt`. If a device moves more than roughly `4.5 km` without a fresh GPS callback while hidden, the fresh fix sent on tab return is compared over ~15 s rather than the full hidden duration and is rejected as `> 300 m/s` (`INVALID_PAYLOAD`) until `loc:last:<sub>` expires (up to `60 s`) — the same family as Known limit #2. The client does not work around the gateway check and does not report a rejected catch-up as `"live again"`.
26. **Install-time-only `tar@7.5.24` transitive under `@mapbox/node-pre-gyp` (`@confluentinc/kafka-javascript`):** `@mapbox/node-pre-gyp@2.0.3` relies on `tar@7`'s streaming `tar.extract()` API (`tar@8` breaks Linux `npm ci` binary extraction), so `npm audit` flags `tar <= 8.0.1` in lockfile resolution. Neither `tar` nor `@mapbox/node-pre-gyp` is imported at runtime, and every production Dockerfile strips both before copying `node_modules` into the distroless runtime image; `infra/ci/audit-prod-deps.mjs` gates CI on all other `high`/`critical` production advisories.
27. **Single-VM Kafka RF=1 & single-VM observability (`infra`):** Production runs a single Kafka KRaft broker (`replication-factor=1`) and co-located observability (OTel Collector, Tempo, Prometheus, Loki, Alloy, Grafana) on the same 16 GB VM. Documented trade-off for a single-VM student demo; multi-broker Kafka and externalized observability remain in "Future roadmap".
28. **Client-clock skew in `location_e2e_latency_seconds` (`gateway` / alerting):** `Broadcaster` observes `location_e2e_latency_seconds` as `nowMs - entry.occurredAt` (client clock), so a mobile device with a skewed clock can skew the SLO burn metric. Same-machine load-test e2e latency (`e2e-probe.mjs`) avoids this by measuring `performance.now()` on one host.
29. **Unfenced `presence-projector` stale-sweep publish (`presence-projector`):** The Redis `SET NX PX` leader lock (`#8`) prevents duplicate sweeps in normal operation, but does not pass a fencing token to Kafka if a single Kafka publish stalls past the 15 s lease TTL; at worst, two replicas emit idempotent duplicate `presence.stale` events.
30. **Post-deploy tuning items (`infra`):** HSTS `max-age` was raised from `86400` to `31536000` (1 year, no `preload`) in `infra/caddy/Caddyfile` after the first stable deploy. The `History Writer Consumer Lag High` threshold was raised from `10` to `200` records (still `for: 1m`) in `infra/grafana/provisioning/alerting/alert-rules.yml`, because the 1k-socket load test showed the old threshold firing on normal bursts (see `docs/LOAD-TEST.md`).

31. **Automatic rollback demonstrated on production (2026-12-23):** PR #26 (`fd50389`) deliberately made the gateway exit at start-up when `NODE_ENV=production` (CI runs in `test`/`development`, so every check was green and the image was built and signed). Deploy workflow run #8 for that SHA: all five cosign verifications passed, `gateway-1` was rolled first and logged `ERROR: gateway-1 did not become healthy within 90s`, the `ERR` trap fired (`Deploy of fd50389... failed during 'gateway-1-rollout'`) and `rollback.sh` redeployed the previous SHA `2c4cc6f` by its recorded digests. `gateway-2` kept serving throughout; both gateways ended healthy on the pre-demo digest `sha256:b4ffe17b...`, `/readyz` returned ready and the smoke test passed. The job still exits red by design. The bad commit was reverted in PR #27 (`ea7be3e`) and is no longer on `main`. Screenshots: `docs/screenshots/phase-4/rollback-*.png`.

32. **Per-container metrics limitation (`infra`):** the production VM runs Docker 29.10.2 with the containerd image store (`io.containerd.snapshotter.v1`). cAdvisor v0.51.0 cannot read container layer metadata there (`failed to identify the read-write layer ID ... layerdb/.../mount-id: no such file or directory`), so it exports host and systemd cgroups only, with no per-container series or `name` label. Upstream tracks this as google/cadvisor#3643 (closed as not planned; no released fix found as of v0.61.1). The Host dashboard's two per-container panels were therefore replaced by per-process panels built from the `process_resident_memory_bytes` and `process_cpu_seconds_total` series that every app service and exporter already exports. cAdvisor still runs and is scraped; changing Docker's storage driver on the live VM was judged riskier than the gain. The "Public TLS Certificate Days Remaining" stat now has thresholds (red under 14 days, orange under 30, green above) instead of Grafana's default, which showed a healthy 89-day certificate in red.

33. **`E2E Latency SLO Burn` paged on an idle system (`infra`):** the burn-rate expression divided by `clamp_min(count, 1)`, so with zero events in the 2 h window it evaluated to `(1 - 0/1) / 0.005 = 200` and the page-severity rule fired. It had been firing since 2026-12-22 14:12 UTC, and had also fired and cleared before the load test whenever the app went idle. The expression now only evaluates when the window holds more than 50 events (`and on() (sum(increase(location_e2e_latency_seconds_count[2h])) > 50)`), so an idle system returns no data and the rule stays normal. Checked against Prometheus: no result now, burn `0.17` during and `0.34` after the load test, against the threshold of `14`. Like other provisioning changes, it needs a Grafana restart after deploy.

### Resolved in Phase 4
| Limit | Fix | Proving test |
|---|---|---|
| **#6** | Pipelined `RedisGatewayPresenceStore.refreshSockets()` in chunks of 200 | `apps/gateway/src/integration/gateway.integration.test.ts` (`[#6]` 1,000-socket pipeline benchmark) |
| **#7** | Await in-flight heartbeat before `unregisterSocket` + post-pass unregister for mid-pass disconnects | `apps/gateway/src/integration/gateway.integration.test.ts` (`[#7]` mid-heartbeat disconnect race) |
| **#8** | Redis `SET NX PX` + compare-and-delete stale-sweep leader lock in `presence-projector` | `apps/presence-projector/src/projector.test.ts` + `presence-projector.integration.test.ts` (`[#8]`) |
| **#9** | `onPartitionsRevoked` rebalance hook + `HistoryWriter.evictPartitions()` | `apps/history-writer/src/writer.test.ts` (`[#9]`) |
| **#10** | Separate `authPool` (`GATEWAY_AUTH_PG_POOL_MAX`) & `historyPool` (`GATEWAY_HISTORY_PG_POOL_MAX`) | `apps/gateway/src/db/postgres.test.ts` (`[#10]`) + `packages/config/src/config.test.ts` |
| **#11** | `@socket.io/redis-adapter` for cross-pod `auth:expired`; `io.local` for `Broadcaster` (Rule 1) & rolling drain | `apps/gateway/src/integration/gateway.integration.test.ts` (`[#11]`) |
| **#12** | Dual-driver `stack-tests` matrix (`confluent`, `kafkajs`) in `.github/workflows/ci.yml` | Verified locally on both drivers (8/8 each) and wired in CI |
| **#13** | Stable `INSTANCE_ID=gateway-1` / `gateway-2` in prod Compose + `KAFKA_OFFSETS_RETENTION_MINUTES=1440` | `packages/config/src/config.test.ts` (`[#13]`) + `infra/compose/docker-compose.prod.yml` |

---

## Upcoming Phase Checklists
- **Phase 4 (Production / Caddy): built 2026-12-17, see the Phase 4 section.** `TRUST_PROXY=1`, Caddy static serving + proxying, e2e in CI, the Esri terms check, the production realm/theme and the plan-scope items below are done. Still open: the real phone test (in "Phase 4 live verification").
  - **Required:** Set `TRUST_PROXY=1` (hop count) in the gateway environment behind Caddy so HTTP and Socket.IO rate limits key on the real client IP instead of Caddy's IP.
  - Have Caddy serve `apps/web/dist` and reverse-proxy `/auth`, `/api`, and `/socket.io` to the gateway (do not add static file serving to the gateway).
  - ~~Wire `npm run test:e2e` into CI~~ Done 2026-12-08 ahead of Phase 3.2 (`web-e2e` job). Known limit #21.
  - **Check Esri's tile terms** before the public deploy (Esri Gray Canvas replaced CARTO; attribution is shown on the map). Known limit #22.
  - Production OIDC/Keycloak redirect and post-logout URIs for the real HTTPS origin; `NODE_ENV=production` guards (`__Host-` cookies, `SESSION_SECRET`, `SESSION_ENCRYPTION_KEY`); set `"loginTheme": "signal"` (plus `internationalizationEnabled: true`, `supportedLocales: ["en"]`, `defaultLocale: "en"`) in the production realm and bake `infra/keycloak/themes/signal` into the production Keycloak image **before** `kc.sh build` (`start --optimized`, theme caching on).
  - Plan scope unchanged: OpenTelemetry traces through Kafka headers, Grafana dashboards, batched `location:batch` emits, Dockerfiles, Caddy + HTTPS VM deploy, Artillery 1k-socket load test.
  - **Test on a real phone** (iOS Safari and Android Chrome) before recording the demo; Phase 3 was verified only in desktop Chromium and a 390 px viewport.
- **Phase 3.1 (login page UI polish): done, see Current Phase.** Original scoped brief in [`docs/UI-IMPROVEMENT-BRIEF.md`](UI-IMPROVEMENT-BRIEF.md), meant to be given to a separate builder (Gemini / Antigravity). Branch `phase-3.1/login-ui` from `main`. Owner decisions already made: login stays always dark, card stays solid (specular rim and shadow layers only, no glass), themed Keycloak page is out of scope. Time-box about half a day to one day; Phase 4 takes priority for grading.
- **Phase 5 (Ship):** final README (architecture diagram, socket and Kafka event flow, trade-offs, load numbers, demo link, assumptions and limitations); accurate `.env.example`; fresh-clone test.
  - **Prototype to `legacy/`:** only after the fresh-clone test and the recorded demo, and only with the owner's approval. Tag first (`git tag prototype-final`), do it in one separate commit, and update root `package.json` scripts, the `test/` and `scripts/` imports, the CI `npm test` step, `.prettierignore` and `eslint.config.mjs`, the root `docker-compose.yml` docs, and the README Setup section.

---

## Decisions That Deviate from the Plan
| Area | Plan | Implemented | Why |
|---|---|---|---|
| Package manager | `pnpm` workspaces (ADR-02) | `npm` workspaces (`npm@11.19.1`) | Owner requested `npm`; avoids lockfile conflict with prototype and gives smoother Windows native-addon resolution |
| Kafka UI image | `provectuslabs/kafka-ui:v0.7.2` | `ghcr.io/kafbat/kafka-ui:v1.4.2` | Provectus repo is archived; Kafbat is the active fork with Kafka 4 KRaft support |
| Zod version | Zod 3 syntax in plan snippets | Zod 4 (`^4.0.0`, `z.strictObject`, `z.uuid`) | Current stable version |
| DB writer group ID | `history-writer` in 03/04 docs | `location-db-writer` | Matches `docs/BUILD-PROMPT.md` Non-Negotiable Rule #4 |
| Logout response (A7) | RP-initiated logout (unspecified transport) | `POST /auth/logout` returns `303 See Other` + `Location` | Keeps `id_token_hint` out of JSON response bodies so browser JS never sees `id_token` (Rule #7) |
| Erasure HTTP method | `POST` for state-changing HTTP in plan 06 | `DELETE /api/locations/history` with strict `Origin` check | REST semantics for resource erasure while preserving full CSRF protection |
| KafkaJS fallback | Cooperative-sticky assignment | Default KafkaJS partitioner/assignor | `kafkajs` lacks cooperative-sticky; `confluent` remains the production default |
| Compose offset retention | Short `offsets.retention.minutes` (plan 04) | Broker default in local Compose | Local dev simplicity; noted in Known limits for production broker config |
| Dev origin & proxy (Phase 3 owner decision) | Direct gateway/CORS or gateway static serving | Single origin via Vite `:5173` proxy (`/auth`, `/api`, `/socket.io` -> `:3000`); `APP_BASE_URL=http://localhost:5173` in dev; no static file serving in gateway | Keeps `SameSite=Lax` HttpOnly session cookies first-party in dev and mirrors Phase 4 Caddy reverse-proxy architecture |
| Own marker rendering & echo (Phase 3 owner decision) | Wait for Kafka echo before drawing own marker | Own marker draws immediately from local GPS fix; peers come strictly from Kafka-backed socket events; own echo in `location:batch` confirms position + updates same-device latency pill; `> 10 s` without echo shows `"Not confirmed"` | Instant local responsiveness while keeping Kafka visibly verified in the status pill without weakening Rule 1 for peers |
| Basemap tile provider (Phase 3) | CARTO Dark Matter / Voyager (`basemaps.cartocdn.com`) | Esri World Dark Gray Canvas / Light Gray Canvas + Reference label layers (`server.arcgisonline.com`) | Anonymous CARTO raster tile URLs now return `"API KEY REQUIRED"` watermark tiles (`ETag: "wm-da89c20e77c1-dark"`); Esri Canvas provides matching minimalist dark/light non-OSM tiles with no API key required |
| Login page visual decisions (Phase 3.1, updated Phase 3.2 PR 1) | Plan §9: solid login card over a dark map; light theme follows saved theme elsewhere | Login stays **always dark**; card stays **solid** (depth from specular rim and shadow layers only, no glass); themed Keycloak login page (`signal` theme, parent `keycloak.v2`, zero `.ftl` overrides) implemented in Phase 3.2 PR 1 with dev realm/Compose wiring | Consistent dark hero with no light/dark flash; safest text contrast over a bright map; seamless visual continuity through Keycloak login with zero external requests and zero `.ftl` upgrade risk |
| Logout form content-type (Phase 3 gateway fix) | `POST /auth/logout` had no form body parser | Added an `application/x-www-form-urlencoded` content-type parser scoped to `/auth/logout` only (encapsulated Fastify scope, body ignored, 1 KB limit) in `apps/gateway/src/auth/routes.ts` | Plain HTML `<form method="POST" action="/auth/logout">` sends `application/x-www-form-urlencoded` by default, which Fastify rejected with `415 FST_ERR_CTP_INVALID_MEDIA_TYPE` |
| Socket.IO Redis adapter (Phase 4, `#11`) | `@socket.io/redis-streams-adapter` (plan 05) | `@socket.io/redis-adapter` over `ioredis.duplicate()` (control events only; `io.local` on broadcaster & drain) | `@socket.io/redis-streams-adapter` requires `node-redis`; `@socket.io/redis-adapter` supports the existing `ioredis` client natively with zero extra Redis client library |
| Health endpoints & metrics (Phase 4, `§5.6`) | `/livez` + OTel metrics exporter (plan 09) | Kept `/healthz` + `prom-client` on internal `METRICS_PORT` (`9464`/`9465`/`9466`) serving `/metrics` & `/healthz` | Preserves existing gateway `/healthz` & `/readyz` contract; gives distroless workers a zero-shell Node `fetch()` healthcheck endpoint |
| Log shipper & TLS expiry metrics (Phase 4, `§5.7`) | Promtail (plan 09) | Grafana Alloy (`grafana/alloy:v1.7.1`) + Blackbox Exporter (`prom/blackbox-exporter:v0.25.0`) | Grafana Alloy is Promtail's active successor; Blackbox Exporter cleanly probes HTTPS cert expiry (`probe_ssl_earliest_cert_expiry`) without exposing Caddy's admin API |
| Prod dependency audit gate (Phase 4, `§5.12`) | Raw `npm audit --omit=dev --audit-level=high` | `infra/ci/audit-prod-deps.mjs` wrapping `npm audit --omit=dev --audit-level=high --json` | Allows only the documented install-time-only `tar@7.5.24` chain (`tar@8` breaks `@mapbox/node-pre-gyp@2.0.3` in Linux builds; stripped from distroless runtime images) while failing on all other high/critical prod advisories |

---

## Later (Deferred / Out of Scope for Now)

### Moved into a planned phase (2026-12-08, owner decision)
- **Phase 4** (`docs/PHASE-4-BUILD-PROMPT.md`): Socket.IO Redis adapter (#11) with two gateway replicas, plus fixes for Known limits #6 to #13.
- **Phase 3.2** (`docs/PHASE-3.2-UI-BRIEF.md`): themed Keycloak login page, live-map HUD polish (label pane, glass rim, marker depth, echo pulse, collapsible permission card, shortcut hints), local-rule command palette, heartbeat Web Worker and `visibilitychange` catch-up (#20), history playback scrubber.

### Future roadmap (buildable; not scheduled)
Each item is buildable; none is scheduled. They are deferred for cost and risk against the 2026-12-31 deadline, not feasibility. The Phase 5 README should list them under "How it scales next / future work". Estimates are builder-days.

| Item | Tier | Effort | Why deferred | When it becomes worth it |
|---|---|---|---|---|
| **H3 viewport-scoped fan-out** | COULD | 3 to 5 days | Changes broadcaster rooms, client viewport subscriptions and the core Kafka-to-socket path graders check; no measurable gain at about 1k users | Tens of thousands of concurrent users, or users spread across many cities |
| **Protobuf + Schema Registry** | COULD | 2 to 3 days | Extra service, re-encoding in every app, unreadable messages in Kafka UI unless wired to the registry; Zod contracts already give a typed, validated schema | Multiple teams or languages producing to the same topics; strict schema evolution rules |
| **Kubernetes + Strimzi manifests** | COULD | 3 to 4 days plus a cluster (kind/k3d to test) | No cluster to run them on, so they would be unverified; a second deploy target to maintain | Moving off a single VM to managed or self-hosted Kubernetes |
| **Multi-broker Kafka (3 brokers, RF=3, `min.insync.replicas=2`)** | Prod target (plan 10) | About 1 day | Three brokers on one VM share one failure point, so the gain is on paper only, and they cost memory | Brokers on separate machines or zones, or Confluent Cloud |
| **`GET /api/presence/near`** (Redis `GEOSEARCH`) | COULD | About 0.5 day | No screen uses it yet | A "people near me" panel or radius filter in the UI |
| **TimescaleDB `daily_user_stats` continuous aggregate** | COULD | About 1 day | Only useful with a stats screen to show it | A personal stats panel (distance and active time per day) |
| **Lazy-loaded Three.js login hero** | Stretch | 1 to 2 days | Decoration only; bundle and performance risk on the first screen | After the demo, if the login needs a bigger first impression |
| **Grafana alerts to a pager or on-call tool** | Beyond plan | About 0.5 day | Email or webhook is enough for a demo | Real users relying on uptime |

### Housekeeping
- PR #3's description was never applied (the `gh` work account cannot edit PRs); PR #4's description was pasted manually. Not worth fixing retroactively.
