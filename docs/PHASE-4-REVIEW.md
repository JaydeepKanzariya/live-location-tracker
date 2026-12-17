# Phase 4 review: fix list for the builder

Reviewed branch `phase-4/production` (17 commits ahead of `main`, head `a0e9025`) on 2026-12-17.

> **Re-review result (2026-12-17, head `d4193f6`): approved for merge and the first live deploy.**
> The builder fixed B1–B6, S1–S12 and the minor items in commits `3e3fb8e..d4193f6`. The reviewer read the changed code for B1–B6 and S1 and re-ran format, lint, typecheck, the dependency audit and unit tests (12/12 tasks); all passed. Integration, stack, e2e and Docker results are from the builder's report and will be confirmed by PR CI.
> Accepted, not blocking: the first deploy has no earlier version to roll back to, and a restore that fails partway leaves the services stopped until fixed by hand.
> The original findings below are kept for the record.

**Verdict: do not deploy yet.** The core of the phase is solid: Rule 1 holds, the multi-replica fixes (#6 to #11) are correct, the observability wiring and the supply-chain setup are close to complete. Six blockers would break the first live deploy, the CI merge, or the load-test evidence. Fix B1 to B6, then the S items, then deploy.

What the reviewer re-ran and saw pass: `v1:format:check`, `v1:lint`, `v1:typecheck` (13/13), `v1:build` (9/9), `v1:test` (all workspaces, gateway 107/107), `node infra/ci/audit-prod-deps.mjs`, `npm test` (v0). Not re-run by the reviewer: integration, stack and e2e suites, and the Docker image builds (the Caddy image was not rebuilt after the ArcGIS change).

Rules for this round: one commit per item or small group, keep every suite green, do not touch the VM, and update `docs/STATUS.md` at the end with what changed.

## Blockers

### B1. The deploy needs Node on the VM, and the VM setup never installs it
- `infra/deploy/deploy.sh:92` runs `infra/keycloak/render-prod-realm.sh`, which calls `node -e` (line 42).
- `infra/deploy/deploy.sh:129` runs `node smoke-test.mjs`.
- `docs/DEPLOY.md` installs only `unattended-upgrades chrony jq git` plus Docker.
- Effect: the first deploy fails at step 2. If it got further, every smoke test would "fail" and trigger a rollback.
- Fix: run both scripts in a container, for example `docker run --rm` with the pinned `node:22-bookworm-slim` digest, the repo mounted read-only and the output path mounted writable. Do not install Node on the host just for this. If you install it anyway, document the exact version and install steps in `docs/DEPLOY.md`.

### B2. No automatic rollback when a new container fails its health check
- `deploy.sh` runs under `set -euo pipefail`, and `wait_healthy` returns 1 on timeout (lines 69 to 71). The calls at lines 107 to 121 are not guarded, so the script exits at once.
- Effect: a bad build that never becomes healthy (the most common failure) leaves gateway-1 broken, never rolls back, and exits 1. Rollback only runs when the smoke test fails (line 143).
- Fix: route every failure after the image pull (`wait_healthy`, `kafka-init`, `db-migrate`, smoke test) through one rollback path, for example a function called from an `ERR` trap or explicit `|| fail_and_rollback`. Keep `--no-rollback` working for the nested call from `rollback.sh`. Prove it in the planned "bad build" drill: a build whose gateway fails `/readyz` must end on the previous SHA with both gateways healthy.

### B3. CI publishes and signs images even when tests fail
- `.github/workflows/ci.yml`, job `images` (around line 255), has no `needs:`.
- Effect: on a push to `main`, a SHA whose tests failed is still pushed and cosign-signed, and `deploy.yml` only checks the signature, so it would deploy that SHA.
- Fix: `needs: [verify, gateway-integration, stack-tests, web-e2e, infra-smoke]` on the publishing part (use the real job ids). See S6 for splitting the job.

### B4. Two required checks were renamed, so the PR can never merge
- `ci.yml:14`: `Lint, Typecheck, Build & Unit Tests` became `Lint, Typecheck, Build, Audit & Unit Tests`.
- `ci.yml:76`: `Gateway integration tests (Testcontainers + Compose)` became `Integration tests (Testcontainers)`.
- The `main` ruleset still requires the old names, so both stay at "Expected, waiting" forever.
- Fix: restore the two old job names. The owner will add the new checks to the ruleset after the first PR run: `Full-stack tests (confluent)`, `Full-stack tests (kafkajs)`, `Build, scan & publish image (<svc>)` for each service, and `CodeQL (JavaScript / TypeScript)`. List these names in `docs/DEPLOY.md`.

### B5. The load test never authenticates, so the 1k-socket numbers would be invalid
- `infra/loadtest/scenario-steady.yml:21,26,41` and `scenario-spike.yml` (same pattern).
- Artillery's Socket.IO engine opens the connection before any flow step, and `beforeScenario` only runs in the HTTP engine, so `assignSession` never sets `{{ cookie }}`. Every socket connects without a session and is rejected.
- `ifTrue` is not honoured on emit steps, so if auth did work all 1,000 users would share (about 333 updates/s instead of about 33).
- `engines: socketio-v3: {}` names a plugin that is not installed or used.
- The steady test holds 1,000 sockets for only about 515 s (users live 205 x 3 s = 615 s, ramp 100 s), short of the required 10 minutes.
- Fix: feed the minted cookies through `config.payload` (CSV) so they are in the context before connect; model sharers and viewers as two weighted scenarios (1:9) instead of `ifTrue`; add a hold phase so all 1,000 sockets are connected for at least 10 minutes; remove the unused engine. Reserve dedicated probe users for `e2e-probe.mjs` (it currently reuses `sessions[0]`, which is also an Artillery sharer). Add a lockfile in `infra/loadtest`. Before the live run, prove locally with 20 users that every socket gets `session:ready` and that sharer and viewer counts match.

### B6. `restore-postgres.sh` would break Keycloak and may corrupt the TimescaleDB restore
- `pg_restore --clean --no-owner --no-acl` as `POSTGRES_USER` recreates the Keycloak tables owned by the superuser with no grants, so the `keycloak_prod` role can no longer read them and Keycloak fails after the restore.
- The tracker database is TimescaleDB. A `pg_restore` into it must be wrapped in `SELECT timescaledb_pre_restore();` and `SELECT timescaledb_post_restore();`, or hypertable chunks are restored incorrectly.
- The gateways keep writing (login upserts) during the restore.
- Fix: restore the Keycloak dump as its owner (or restore ownership and grants afterwards); wrap the tracker restore in the Timescale pre and post calls; stop the gateways too and start them after. The acceptance item "test one restore" must be run against this fixed script, with Keycloak login and history both checked afterwards.

## Should fix before the live deploy

- **S1. A failed Redis publish can crash a gateway.** `@socket.io/redis-adapter` 8.3.0 calls `pubClient.publish(...)` without a catch (`dist/index.js` lines 473, 597 and others), the pub client is `redis.duplicate()` with `maxRetriesPerRequest: 3`, and no service has an `unhandledRejection` handler. During a Redis blip, a logout calls `endSession`, the publish rejects, and the pod exits and drops all its sockets. Fix: give the adapter's pub client error-tolerant publish handling (or a wrapper that catches and logs), and add a logging `unhandledRejection` handler in every service. Add a test.
- **S2. Kafka revoke hook (#9) misses lost assignments on kafkajs.** `packages/kafka/src/kafka-adapter.ts:78-99` evicts only on the `REBALANCING` event; kafkajs re-joins after `UNKNOWN_MEMBER_ID` or a crash restart without it. Fix: on `GROUP_JOIN`, evict `previous minus next` before replacing the assignment. Add a test.
- **S3. `.env.example:115` sets `METRICS_PORT=9464`.** Every service reads the root `.env` in dev, so copying the example makes history-writer and presence-projector fail with `EADDRINUSE`. Fix: comment it out with a note about the per-service defaults (9464, 9465, 9466).
- **S4. A span status message can leak coordinates.** `apps/gateway/src/broadcaster.ts:231` sets `span.setStatus({ message: err.message })`; on Node 24 a `JSON.parse` error quotes part of the record (lat, lng, user id) into Tempo. Fix: a fixed status message such as `parse_error` or `schema_invalid`; check the other services for the same pattern.
- **S5. The audit gate allowlists by package name.** `infra/ci/audit-prod-deps.mjs:16-20,45-47` would also hide a future advisory against `@confluentinc/kafka-javascript` itself. Fix: allowlist the specific GHSA ids with a review-by date.
- **S6. The `images` job holds `packages: write` and `id-token: write` on PR runs.** Fix: split into a scan job (PRs and main: `contents: read`, `security-events: write`) and a publish-and-sign job that runs only on push to `main` and `needs` the test jobs (B3).
- **S7. Deploy verifies by tag and then pulls by tag again.** Fix: resolve each image digest during `cosign verify` and deploy by `@sha256:` so a moved tag cannot slip in unverified.
- **S8. The rendered realm file may be unreadable by Keycloak.** `render-prod-realm.sh` writes it with mode 600 owned by the deploy user, but the Keycloak container runs as uid 1000. If the VM user's uid is not 1000, `--import-realm` cannot read it. Fix: set ownership or group so uid 1000 can read it (mode 640 with a matching group), and check the import in the Keycloak logs on the first boot.
- **S9. Unset alert webhook drops alerts silently.** Compose defaults `GRAFANA_ALERT_WEBHOOK_URL` to `http://127.0.0.1:9/disabled`. Fix: make it required with `:?` in production Compose.
- **S10. `.dockerignore` excludes only root `.env` files.** `apps/web/.env.local` (holds the ArcGIS key locally) enters the Caddy build context, and Vite would inline it in a local build. Fix: add `**/.env*` and keep `!.env.production.example` only if needed.
- **S11. Load-test cleanup leaves app data.** `cleanup-users.mjs` deletes Keycloak users but not their gateway sessions in Redis, history rows or presence entries. Fix: delete those too, or document exactly what remains and when it expires.
- **S12. The Keycloak `master` realm login is public.** Caddy blocks `/admin` but `/realms/master/...` (where the admin console logs in) is still reachable on `auth.<domain>`. Fix: block `/realms/master` at Caddy as well; the admin console is only used over the SSH tunnel.

## Minor

- `infra/compose/docker-compose.prod.yml` Caddy healthcheck ends in `|| exit 0`, so it can never fail. Use a real check or remove it.
- `backup-postgres.sh` defaults to 14-day retention; the owner chose 7 days.
- Compose publishes `443/udp` but the Caddyfile only enables `h1 h2`. Either enable HTTP/3 or drop the UDP port.
- HSTS `max-age=86400` is short; `.dev` is HSTS-preloaded anyway, so this is cosmetic. Raise it after the first stable deploy.
- The history-lag alert threshold (10 messages for 1 minute) may fire under normal load; tune it from the load-test numbers.
- `location_e2e_latency_seconds` uses the client's `occurredAt`; a phone with a wrong clock skews the SLO alert. Note it in Known Limits.
- The presence-projector leader lock has no fencing during a long Kafka publish (duplicate, idempotent stale events only). Note it in Known Limits, or set a producer `message.timeout.ms` below the lock TTL.
- Open question, not a production issue: `npm run v1:dev` (turbo) hangs the gateway silently on the owner's Windows machine, while `npm run dev -w @llt/gateway` works. Check whether this also happens on `main`; if it is new in Phase 4, find the cause.

## Checked and found correct

- Rule 1: `location:batch` and `user:offline` use `io.local`; the drain uses `io.local.emit` and `io.local.fetchSockets`; only `endSession` crosses pods through the Redis adapter.
- #6 pipelined heartbeat, #7 mid-heartbeat disconnect guard, #8 leader lock (Lua acquire and renew, compare-and-delete release), #9 on the Confluent driver, #10 separate pools, #13 config.
- Spans, logs and metric labels carry no lat, lng or raw `sub` (apart from S4); metric labels are low-cardinality.
- All third-party actions SHA-pinned; per-job permissions; `web-e2e` still on the dev stack; dual-driver stack tests; Trivy CRITICAL gate with SARIF; SBOM; cosign keyless signing only on push to `main`; image names and the signing identity match what `deploy.yml` verifies.
- Dockerfiles: `turbo prune`, pruned `npm ci`, prod deps only, digest-pinned distroless `nonroot`, `ENTRYPOINT node`, exec-form healthchecks.
- Observability: collector pipeline complete; Prometheus targets match services and ports; all nine required alerts present and their metrics exist; Grafana not anonymous; Tempo and Loki linked both ways.
- Caddy: `/admin`, `/metrics`, `/healthz` blocked; sticky cookie with `/readyz` active health checks; CSP includes `worker-src 'self'` and the ArcGIS tile host; the ArcGIS key is injected at runtime, not baked into images.
- Keycloak realm: registration off, brute-force protection on, password policy, PKCE S256, redirect URIs only for `https://<app domain>`, dev-default secrets refused by the render script.
