# Phase 4 builder prompt: Production-grade

> Give everything below the line to the builder agent, with the repository open on branch `phase-4/production` (cut from `main` **after Phase 3.2 is merged**; do not start before that, see section 5.13). Written 2026-12-08, revised the same day after a repo check and again when the owner chose one phase at a time, and refreshed on 2026-12-09 after Phase 3.2 merged. Project deadline 2026-12-31; the plan submits on 2026-12-30.

---

You are building **Phase 4 (Production-grade)** of Live Location Tracker v1. Phases 0, 1, 2, 2.1, 3, 3.1 and 3.2 are merged to `main` and CI is green. Your job: make the system observable, containerised, secure at the edge, load-tested and deployed behind HTTPS, following common industry practice for a single-VM production deploy. Then stop for owner review. **Do not start Phase 5** (README, demo, `legacy/` move).

## 1. Read first, in this order

1. `docs/BUILD-PROMPT.md`: sections 2, 4 (the nine non-negotiable rules), 5, 7 and 8 still apply. Section 6, "Phase 4", is the scope line.
2. `docs/STATUS.md`: "Upcoming Phase Checklists", "Known Limits" (especially #6, #11, #13, #20, #21, #22, #23) and "Decisions That Deviate from the Plan".
3. `docs/plan/09-observability-reliability.md`, `docs/plan/10-infrastructure-devops.md`, `docs/plan/05-realtime-gateway.md` (batching, drain), `docs/plan/06-auth-security.md`, `docs/plan/11-testing-strategy.md` (Artillery row), `docs/plan/12-roadmap.md` (risks, week 4).
4. `DESIGN.md` only if you touch UI (you should barely need to).

## 2. Deadline and pacing

Phase 3.2 merged on 2026-12-09. The plan gave Phase 4 until Dec 24 and Phase 5 needs Dec 25 to 30. **Target handoff: 2026-12-24** (Phase 4 starts from the `main` that contains Phase 3.2). The owner has decided: **build all of Phase 4 properly. Every item in section 5 is required; nothing is optional and nothing gets cut for time.** Work in the order of section 5 because later items build on earlier ones, not because later items are expendable. Do each item to production standard rather than rushing to the next. If the full scope genuinely cannot fit by 2026-12-24, tell the owner early with a revised date. Do not silently drop or thin out an item.

## 3. Ground truth: what already exists (checked 2026-12-08, do not rebuild)

- **Batched `location:batch` emits exist** (`apps/gateway/src/broadcaster.ts`, default `flushIntervalMs: 150` in `apps/gateway/src/app.ts`, newest entry per user per flush). Phase 4 work here is **verify, instrument, measure**, not build.
- **Health and shutdown:** the gateway serves `/healthz` and `/readyz` (Postgres deliberately excluded from `/readyz`; keep it that way). All three services handle `SIGTERM`. The plan text says `/livez`; keep `/healthz`.
- **Tracing groundwork only:** `packages/observability` has `injectTraceHeaders` / `extractTraceContext` over `@opentelemetry/api`, and the `packages/kafka` adapters call them. There is **no OTel SDK, no exporter, no app spans, no `/metrics`, no Prometheus/Grafana/Tempo/Loki, no Dockerfiles, no Caddy, no production Compose**.
- **Production config guards exist** in `packages/config/src/index.ts`: in `NODE_ENV=production`, dev defaults for `SESSION_SECRET`, `SESSION_ENCRYPTION_KEY` and `OIDC_CLIENT_SECRET` are rejected and `SESSION_SECRET` must be at least 32 chars. `INSTANCE_ID` falls back to `hostname()` in production (this is Known limit #13).
- **Keycloak is dev-only:** `infra/compose/docker-compose.yml` runs `start-dev` (embedded H2, HTTP, `admin/admin`). `infra/keycloak/tracker-realm.json` has **localhost-only** redirect/post-logout URIs and web origins, and plaintext passwords `alice`/`bob`. None of this may reach production as-is.
- **Kafka** is `apache/kafka:4.1.0`, single-node KRaft, `24 h` retention, topics created by `kafka-init`.
- **CI** (`.github/workflows/ci.yml`, Node 22): verify, secrets-scan (gitleaks), gateway-integration (incl. `test:stack`), web-e2e (Playwright against the real stack, added before Phase 3.2), infra-smoke.
- **Playwright** (`apps/web/playwright.config.ts`): `baseURL http://localhost:5173`, 1 worker, 0 retries; 8 tests, 24/24 at `--repeat-each=3` locally (about 8 minutes). Two of those tests once hit a 90 s timeout on their first repeat right after the stack booted (cold start, not reproduced); if CI shows that, re-run the job before treating it as a bug. The gateway test `src/auth/routes.test.ts` also timed out once while the e2e suite ran at the same time (it passes alone); treat it as load-sensitive.
- Logging is pino with coordinate redaction and hashed user ids. Keep it.
- The Vite dev proxy already models the production shape: one origin, `/auth`, `/api`, `/socket.io` to the gateway. Caddy must reproduce exactly that.

## 4. Owner decisions: recommended defaults

Ask these in your first reply. If the owner says "use the defaults", use them.

| # | Decision | Recommended default | Why |
|---|---|---|---|
| D1 | VM | Ubuntu 24.04 LTS, **4 vCPU / 16 GB**, at least 80 GB SSD, any mainstream provider; plus a small separate machine (or the owner's PC) as the load generator | Kafka + Keycloak + Timescale + Redis + 5 app containers + Collector/Prometheus/Tempo/Loki/Grafana do not fit in 8 GB |
| D2 | Hostnames | `app.<domain>` for the app and `auth.<domain>` for Keycloak; `grafana.<domain>` for Grafana (login required) | Keycloak's paths cannot share a host with the gateway's `/auth/*` routes; separate hosts also keep the `__Host-` cookie scoped to the app |
| D3 | Production IdP | Keycloak on the same VM, production mode, backed by Postgres | Free, realm-as-code, same IdP as dev and tests |
| D4 | Observability placement | Same VM, behind auth, with memory limits | Simplest for a single-VM demo; document the trade-off |
| D5 | Image delivery | CI builds and pushes to GHCR tagged by git SHA; the VM pulls by tag | Reproducible, rollback = previous tag |
| D6 | Deploy trigger | GitHub Actions `deploy` workflow: `workflow_dispatch` plus a protected `production` environment with the owner as required reviewer; `infra/deploy/deploy.sh` is the same steps for a manual fallback | Real CD with a human approval gate; no unreviewed auto-deploy to the graded URL |
| D7 | Gateway replicas | **2 gateway replicas** behind Caddy (sticky sessions + Socket.IO Redis adapter); 1 history-writer; 2 presence-projectors (with the leader lock in 5.11) | Proves the horizontal-scaling story the architecture claims (per-instance broadcaster groups, cross-pod fan-out) on the live system |

Provisioning the VM, buying a domain, pointing DNS and creating cloud accounts are **owner actions**. Tell the owner exactly what you need and wait. Never guess a host or IP.

## 5. Scope, in priority order

### 5.1 DONE BEFORE PHASE 3.2: `npm run test:e2e` in CI (Known limit #21)
Added on 2026-12-08, ahead of Phase 3.2, as the `web-e2e` job in `.github/workflows/ci.yml`. It builds, starts Compose, migrates and runs `npm run test:e2e`, caches Chromium per Playwright version, uploads traces, screenshots and process logs on failure, and keeps `retries: 0`. **Your only job here:** keep it green while you change CI. When you SHA-pin Actions (5.12), pin this job's actions too. When you add the production Compose and Caddy, keep this job on the dev stack; do not point it at production.

### 5.2 MUST: container images
- One multi-stage Dockerfile per service (`gateway`, `history-writer`, `presence-projector`; `simulator` only if the load test needs it). Use **`turbo prune <app> --docker`** so each image contains only that app's workspace graph, `npm ci` from the pruned lockfile, build, then a runtime stage with **production dependencies only**.
- Base image pinned to a specific version **and digest**. Distroless (`gcr.io/distroless/nodejs22-debian12`) only if `@confluentinc/kafka-javascript`'s native binary loads there (it needs glibc, so **not** Alpine for the runtime stage unless you prove it works). Otherwise `node:22-bookworm-slim`. Record which, and why.
- Runtime: non-root user, `NODE_ENV=production`, `ENTRYPOINT ["node", ...]` (no `npm start`, so `SIGTERM` reaches Node), OCI labels (`org.opencontainers.image.source`, `.revision`), `HEALTHCHECK` or a Compose healthcheck against `/healthz`, no `.env`, no source maps of secrets, no dev tools. A root `.dockerignore` excluding `node_modules`, `.git`, `.env*`, test output and the v0 prototype.
- Build in CI with Buildx and layer caching. Scan with **Trivy**: fail on fixable `CRITICAL`, report `HIGH` (upload SARIF to GitHub code scanning). Generate an SBOM (Syft or `docker buildx --sbom`) and attach it to the image. On `main`, push to **GHCR** tagged with the git SHA using `GITHUB_TOKEN`, with least-privilege `permissions:` per job. **Sign images with cosign** (keyless, GitHub OIDC), and have the deploy verify the signature before pulling.
- **The web app is static files served by Caddy, never by Node.** No static serving in the gateway (owner decision in STATUS). Production Vite build: hashed assets, no public source maps (use `hidden` maps or none).

*Done when:* each image builds in CI, runs as non-root, passes Trivy's critical gate, and a container `docker stop` shows a graceful shutdown in the logs within the grace period.

### 5.3 MUST: production Compose and runtime hardening
`infra/compose/docker-compose.prod.yml` (standalone, not an overlay on the dev file, so dev ports and defaults can never leak in):
- **Only Caddy publishes ports (80, 443).** Everything else is on an internal Docker network with **no `ports:`**. Note: Docker-published ports bypass `ufw`, so a stray `ports:` entry would be public even with a firewall.
- Every service: pinned image tags, `restart: unless-stopped`, healthchecks, `depends_on: condition: service_healthy`, `init: true` for Node services, `stop_grace_period` longer than the gateway drain, `security_opt: [no-new-privileges:true]`, `cap_drop: [ALL]` where it works, `read_only: true` + `tmpfs` where it works, **memory limits** on every container, and **log rotation** (`json-file` with `max-size`/`max-file`) so logs cannot fill the disk.
- Named volumes for Postgres, Kafka, Redis and Grafana/Prometheus data.
- **Kafka (prod):** `auto.create.topics.enable=false`, topics created by an init job with the plan's partition counts, `retention.ms` 72 h for `location-updates` (STATUS Known limit #4), `offsets.retention.minutes` set (Known limit #13). RF=1 is a documented limitation of the single VM.
- **Redis:** not exposed, password set (`requirepass`/ACL) and wired through config, AOF on so a restart does not log everyone out. Say what you chose.
- **Postgres/Timescale:** strong generated password, a separate database and user for Keycloak, nothing exposed.
- **Migrations** run once as a one-shot service (`restart: "no"`) that the apps wait on.
- Secrets come from a `.env.production` on the VM (mode `600`, never committed) or Docker secrets. Commit `.env.production.example` with every key and **no real values**. Generate secrets with `openssl rand -base64 48` or similar, and document the command.

### 5.4 MUST: Caddy, TLS and edge security
`infra/caddy/Caddyfile`:
- Automatic HTTPS for `app.<domain>` and `auth.<domain>` (Let's Encrypt). HTTP redirects to HTTPS.
- `app.<domain>`: serve `apps/web/dist` with SPA fallback to `index.html`; reverse-proxy `/auth/*`, `/api/*`, `/socket.io/*` to the gateway. Verify WebSocket upgrade works and is not downgraded to long-polling. `encode zstd gzip`. `Cache-Control: public, max-age=31536000, immutable` for hashed assets; `no-cache` for `index.html`.
- `auth.<domain>`: reverse-proxy to Keycloak. **Block `/admin` publicly** (reach the admin console only over an SSH tunnel), or restrict it by IP if the owner prefers.
- Security headers on the app host: `Strict-Transport-Security` (start with a short `max-age`, do not add `preload`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy` allowing `geolocation=(self)` only, `frame-ancestors 'none'`, and a **Content-Security-Policy** listing exactly what the app loads (self, self-hosted fonts, Esri tiles on `server.arcgisonline.com`, `data:`/`blob:` images if used, `connect-src 'self' wss://app.<domain>`, `worker-src 'self'` for the Phase 3.2 heartbeat worker). Roll it out as `Content-Security-Policy-Report-Only` first, fix every violation in the console, then enforce. Remove the `Server` header.
- **`TRUST_PROXY=1`** in the gateway environment (R3-2). Hop count `1` is correct **only** if Caddy is the single proxy. If a CDN or Cloudflare proxy sits in front, stop and recompute. Prove it with an automated test or two real client IPs showing separate rate-limit buckets, and confirm the `TRUST_PROXY=false` production warning no longer appears.
- `/metrics` and internal health detail are **not** reachable through Caddy.
- *Verify:* SSL Labs grade A or better, and Mozilla Observatory or securityheaders.com grade A or better (record both).

### 5.5 MUST: production auth (Keycloak and the gateway)
- Keycloak in **production mode**: `start --optimized` (or `start`) with `KC_DB=postgres`, `KC_HOSTNAME=https://auth.<domain>`, `KC_PROXY_HEADERS=xforwarded`, `KC_HTTP_ENABLED=true` (TLS ends at Caddy), the health endpoint enabled, and a bootstrap admin from secrets (not `admin/admin`; delete or disable the bootstrap admin after creating a permanent one).
- **A production realm import** separate from the dev one, with redirect URIs, post-logout URIs and web origins for `https://app.<domain>` **only** (no localhost, no wildcards beyond the needed path), supplied by env placeholders or generated at deploy time, not hand-edited in the admin UI. Rotate the client secret. `registrationAllowed: false`, **brute-force detection on**, a password policy, sensible SSO idle/max session lengths, PKCE `S256` required on the client.
- **Login theme:** Phase 3.2 (`docs/PHASE-3.2-UI-BRIEF.md`, merged before you start) adds a `signal` Keycloak theme under `infra/keycloak/themes/signal`. The production realm must set `loginTheme: signal` **and the same single-locale settings as the dev realm** (`internationalizationEnabled: true`, `supportedLocales: ["en"]`, `defaultLocale: "en"`; without them the page loses `<html lang>` and the axe result). The production Keycloak image must include the theme **before** `kc.sh build` (with `--optimized`). Theme caching stays on in production.
- Demo users (alice, bob) exist with **strong non-default passwords that are never committed**. Give the owner the passwords out of band.
- Gateway: `NODE_ENV=production`, `APP_BASE_URL=https://app.<domain>`, `OIDC_ALLOW_INSECURE=false`, real `OIDC_ISSUER_URL`. Confirm in a browser: the session cookie is `__Host-` prefixed, `HttpOnly`, `Secure`, `SameSite=Lax`, and no token is visible to JS (Rule 7).
- Open the themed login page on the live `auth.<domain>` host and check: the self-hosted theme fonts load, there are zero blocked or external requests under Keycloak's own CSP, and axe reports 0 serious or critical issues on desktop and a 390 px viewport.
- *Done when:* a real login and logout on the live URL work end to end, and logout lands back on the app.

### 5.6 MUST: OpenTelemetry traces and metrics
- Add the OTel Node SDK (verify current stable versions) with a shared initialiser in `packages/observability`, loaded **before** other imports (for example `node --import ./otel.js`). Disabled when `OTEL_SDK_DISABLED=true` and in unit tests. Configured through the standard env vars (`OTEL_SERVICE_NAME`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_TRACES_SAMPLER=parentbased_traceidratio`, `OTEL_TRACES_SAMPLER_ARG`). Set `1.0` in dev and the load-test environment and about `0.05` in steady production.
- Export OTLP to an **OpenTelemetry Collector**, which forwards traces to **Grafana Tempo** (with the collector doing batching and memory limiting). Apps never talk to the backend directly.
- Spans following **OTel semantic conventions** (`messaging.system=kafka`, `messaging.destination.name`, `messaging.operation.type`, `messaging.kafka.message.key` hashed or omitted, `db.system.name`): `socket location:update` (children for Redis dedupe/rate-limit and `kafka.produce`), `kafka.consume` in broadcaster, history-writer and presence-projector with the extracted parent context, `socket.emit location:batch`, `db.insert`. Batch consumers use **span links** to the N producer spans, not one parent.
- Prometheus metrics (OTel metrics with a Prometheus exporter, or `prom-client`; pick one and use it everywhere), on a **separate internal port** per service: `socket_connections`, `location_updates_total{result}`, `kafka_produce_duration_seconds`, `socket_emit_batch_size`, event-loop lag, `events_consumed_total{group}`, `events_invalid_total{reason}`, `db_batch_duration_seconds`, `db_rows_inserted_total`, `history_downsampled_total`, `dlq_records_total`. Consumer lag per group and partition from **kafka-exporter** (or Kafka's own JMX metrics through the collector; say which).
- **Cardinality and privacy:** no user id, event id, socket id or coordinates in metric labels; no raw coordinates or raw user ids in span attributes or logs (hashed id only). Add a unit test that captures spans and asserts no `lat`, `lng` or raw `sub` attribute.
- Inject `trace_id` into pino log lines so logs and traces correlate.
- *Acceptance:* one screenshot or export of a **single event's trace across gateway, Kafka and at least two consumers**, in `docs/screenshots/phase-4/`.

### 5.7 MUST: Grafana dashboards and alerts as code
- `infra/grafana/` provisioned datasources (Prometheus, Tempo, Loki if used) and three dashboards from plan 09: **Live overview**, **Kafka**, **History pipeline**. Commit them as JSON. No click-built dashboards.
- Grafana is not anonymous: admin password from secrets, sign-up off, reachable only behind auth (`grafana.<domain>` with Grafana login, or an SSH tunnel).
- Prometheus retention bounded (time and size).
- **Alert rules as code** (Grafana alerting or Prometheus rules) for every alert in plan 09: e2e latency SLO burn, history lag, DLQ receiving, produce failures, event-loop lag. Add gateway-down, consumer-group-has-no-members, disk usage > 80 % and certificate expiry < 14 days. Route them to a contact point the owner picks (email or a webhook). **Fire one alert deliberately** (stop history-writer until history lag trips) and screenshot it firing and resolving.
- **Loki + Grafana Alloy** (or Promtail) shipping all container logs, with a Loki datasource and the trace-to-logs link (Tempo `trace_id` → Loki) working in Grafana. Bounded Loki retention.
- Host metrics with node-exporter (CPU, memory, disk, network) and container metrics with cAdvisor, on the Live overview dashboard or a fourth **Host** dashboard.

### 5.8 MUST: deploy to the VM
- **Host hardening** (document each step in `docs/DEPLOY.md`): non-root sudo user, SSH keys only (password and root login disabled), firewall allows only 22/80/443, unattended security upgrades, time sync on (`chrony`/`systemd-timesyncd`; clock skew affects Known limits #4 and #18), Docker Engine from the official repo, Docker log rotation defaults.
- **Continuous deployment (D6):** a `deploy` workflow (`workflow_dispatch` + protected `production` environment, owner as required reviewer, `concurrency` so two deploys never overlap) that SSHes to the VM with a deploy-only key stored as an environment secret, verifies cosign signatures, pulls images by SHA tag, runs migrations, `docker compose up -d`, waits for healthchecks and runs the smoke test. **If the smoke test fails, it rolls back automatically to the previous SHA** and the workflow fails. `infra/deploy/deploy.sh` runs the same steps by hand. The VM keeps a record of the currently deployed and previous SHA.
- **Zero-downtime gateway rollout:** with two gateway replicas, restart them one at a time (drain first: `/readyz` 503, wait, stop), so a deploy does not drop every live socket at once. Show in the deploy log that clients on the other replica stayed connected.
- **Post-deploy smoke test:** `/readyz` 200 through Caddy, TLS valid, and a Playwright login as alice against the live URL. Read-only: never call `DELETE /api/locations/history` against production.
- **Backups:** nightly `pg_dump` (or `pg_basebackup`) of the app and Keycloak databases to a location off the VM or at least off the Docker volume, with retention. **Test one restore** and record it. Redis and Kafka data are rebuildable and do not need backup; say so.
- `docs/RUNBOOK.md`: deploy, rollback, restart one service, rotate a secret, restore from backup, read consumer lag, where logs, traces and dashboards live.
- **External uptime check** on `https://app.<domain>/readyz` and `https://auth.<domain>` health, from a free external monitor, alerting the owner.
- *Acceptance:* **the live HTTPS URL signs in through the IdP and shows two users moving** (two browser profiles, or one browser plus the simulator).

### 5.9 MUST: load test (1k sockets)
- Put it in `infra/loadtest/`, using Artillery with the Socket.IO engine (verify the current Artillery Socket.IO support; use `artillery-engine-socketio-v3` if needed).
- **Authentication without a backdoor.** Virtual users must carry real sessions. Recommended: a pre-test script creates N load-test users through the Keycloak admin API, performs the real authorization-code login for each **at a paced rate**, and saves the session cookies to a local file the Artillery scenario reads. **No test-only login endpoint, auth bypass or flag in production code.** If the auth rate limits block session minting, raise them **only through env for the test window**, record the values, and restore them afterwards. Delete the load-test users after the run. Stop and ask if this is not feasible.
- **Run the generator on a separate machine from the VM** (a second small VM or the owner's PC). Running both on one box makes the numbers meaningless. Measure end-to-end latency on the generator (a client that emits and another that receives on the same machine and clock), not across machines.
- Plan: ramp to **1,000 concurrent sockets**, about 1 in 10 sharing at the 3 s interval and all receiving `location:batch`, then hold for **at least 10 minutes**. Also run one short spike (0 to 1k in 60 s) to exercise handshake limits and the `/auth` path.
- Record in `docs/LOAD-TEST.md` (and summarise in STATUS): VM and generator specs, scenario, sockets reached, updates/s accepted, e2e p50/p95/p99, `socket_emit_batch_size` distribution, gateway CPU, memory and event-loop lag, consumer lag peak and drain time, `rate_limited`/`unavailable`/error counts, and Grafana screenshots from the run. **Report the numbers you got, including bad ones.** If 1k does not hold, say what broke and at what number. Do not tune the scenario until it looks good.
- Run against the production topology (**two gateway replicas**). Include in the report that peers on gateway A received updates from users on gateway B (cross-pod fan-out through Kafka), and how load split across the replicas.
- **Resilience runs during load** (record the effect on e2e latency, errors and recovery time for each): restart one gateway replica (clients reconnect to the other and get a fresh `presence:snapshot`), stop history-writer for 2 minutes (the live map is unaffected; lag grows then drains), restart Redis.

### 5.10 MUST: smaller required items
- **Esri tile terms (Known limit #22):** read Esri's current terms for World Dark/Light Gray Canvas for a public, non-commercial student demo. Record the finding and link in STATUS. Attribution stays visible. If the use is not allowed, **stop and propose** an alternative (Stadia Alidade Smooth Dark or MapTiler; both need a domain-restricted key that is never committed).
- **Real phone test:** the owner does this. Write a checklist in `docs/DEPLOY.md` covering iOS Safari and Android Chrome on the live URL: sign in, grant location, move, background the tab for 60 s, return, sign out, check that the CSP did not break tiles. Known limit #20 is resolved for desktop hidden tabs, but iOS Safari and most mobile browsers still suspend backgrounded pages entirely, and Known limit #25 (plausibility rejection after long travel while hidden) can show up. Those are the likely findings. **Document them; do not fix them in Phase 4.**
### 5.11 MUST: multi-replica production and the known limits it exposes
Running two gateways and two projectors (D7) turns several Known Limits from theory into live behaviour. Fix each one with a proving test (unit, integration or `test:stack`) tagged with its limit number, then move it in STATUS from "Known Limits" to a "Resolved in Phase 4" table.
- **#11 Socket.IO Redis adapter** (`@socket.io/redis-adapter` or the sharded/streams variant; verify which fits Redis 7 and the current Socket.IO): logout and session expiry reach sockets on the other gateway immediately, not after the `5 s` sweep. Note: **live location fan-out must still come only from each gateway's own Kafka broadcaster** (Rule 1). The adapter carries control events (logout/expiry) only. Say this in a code comment and prove it in a test.
- **Sticky sessions in Caddy** (`lb_policy cookie` with a dedicated cookie, plus `health_uri /readyz` active health checks) so Socket.IO's polling handshake stays on one replica. Verify WebSocket upgrade still succeeds.
- **#13 Stable `INSTANCE_ID`** per gateway replica in Compose (`gateway-1`, `gateway-2`), plus `offsets.retention.minutes` in the production broker, so redeploys do not leave orphan `broadcaster-*` groups. Show the Kafka UI consumer-group list after two deploys.
- **#8 Stale-sweep leader lock** for multiple projector replicas: a Redis `SET NX PX` lease (renewed, released on shutdown) so only one replica sweeps. Test: two projectors produce one `presence.stale` per user.
- **#6 Pipelined socket-lease heartbeat:** batch the `20 s` refresh into Redis pipelines (or one Lua call per chunk). Measure the before and after time per pass at 1k sockets.
- **#9 history-writer rebalance:** clear `userState` entries for revoked partitions on rebalance. Test it.
- **#10 Separate Postgres pool** for the history REST API, so login upserts cannot starve it (or the reverse). Make it configurable through `@llt/config`.
- **#12 `test:stack` on both Kafka drivers in CI** (a matrix: `confluent` and `kafkajs`).
- **#7 Mid-heartbeat disconnect race:** skip re-registering a socket that disconnected during the pass (check the socket is still connected before writing its lease). Test it.

### 5.12 MUST: supply chain and repository hygiene
- **Renovate or Dependabot** for npm, Dockerfiles, Compose images and GitHub Actions, grouped and scheduled weekly so it does not flood PRs.
- **Pin every third-party GitHub Action to a full commit SHA** (with the version in a comment).
- `npm audit --omit=dev --audit-level=high` in CI (or the Trivy filesystem scan), failing on high or critical issues in production dependencies.
- **CodeQL** (JavaScript/TypeScript) workflow on PRs and weekly.
- `SECURITY.md` explaining how to report a vulnerability, and a PR template (what/why, test evidence, screenshots) per plan 10.
- Branch protection on `main` is the owner's setting. Give the owner the exact list of required status checks to enable.

### Out of scope for Phase 4 (do not build without a separate owner decision)
These are COULD-tier or other-phase items. "Build it all" means all of Phase 4, not these: Kubernetes and Strimzi, multi-broker Kafka, H3 fan-out, Protobuf + Schema Registry, anything under "Later" in STATUS. (The history scrubber, themed Keycloak page, live-map HUD polish, command-palette extras and the Web Worker heartbeat (#20) were finished in Phase 3.2; do not rebuild or rework them.) Note new ideas under "Later"; do not implement them.

### 5.13 Phase 3.2 comes first
The owner runs one phase at a time. **Phase 3.2** (`docs/PHASE-3.2-UI-BRIEF.md`: whole-app UI polish, a heartbeat Web Worker, the Keycloak `signal` theme, history playback) **is merged to `main` (PR #12 and PR #13, 2026-12-09) before you start.** Check that first: if `docs/STATUS.md` does not show Phase 3.2 as merged, stop and tell the owner. Then build on top of it, so the live URL, the load test and the demo all run the polished build.
- Read STATUS's "Phase 3.2" section and the Keycloak hand-off note (section 5.5 here).
- Phase 3.2 added a heartbeat Web Worker, so the CSP needs `worker-src 'self'`; confirm in the browser console that nothing it loads is blocked.
- Do not rework `apps/web/**` or the theme beyond what production needs (build config, env, CSP fixes). If you find a Phase 3.2 bug, report it to the owner instead of fixing it silently.

## 6. Rules that bite in this phase

1. The nine non-negotiable rules in `docs/BUILD-PROMPT.md` §4 still hold. Instrumentation must not create a path around Kafka, move `userId` out of the session, or log coordinates.
2. **Never commit secrets**: `.env.production`, SSH keys, Keycloak passwords, client secrets, load-test cookies, TLS material, or the VM's IP. Check `git diff --stat` and run gitleaks before every push.
3. **Owner approval first** for anything outward-facing or hard to reverse: creating or resizing the VM, DNS changes, firewall changes, deleting volumes, `down -v` on the VM, restoring a backup, running the load test against the live URL. Describe the action, then wait.
4. **Least privilege everywhere:** containers non-root, workflow `permissions:` minimal, Keycloak admin console not public, Grafana and Kafka UI not anonymous.
5. **Run it for real.** No claim from reading config. State the command and what you saw. If something could not be run, say so.
6. Existing gates must stay green: `npm run v1:format:check`, `v1:lint`, `v1:typecheck`, `v1:build`, `v1:test`, `npm test` (v0 prototype), `test:integration` (all three apps), `test:stack` on both Kafka drivers (kafkajs locally), `test:e2e`. The web initial JS budget (162.87 KB gzip, limit 200 KB) must not regress. The OTel SDK must not end up in the web bundle.
7. Small conventional commits, one concern each, on `phase-4/production`. **Do not merge or open the PR yourself**; the owner does that. **No AI attribution** (no `Co-Authored-By`, no "Generated with") in commits or docs in this repository.
8. Keep `docs/STATUS.md` current as you go: new Known Limits, and every deviation from the plan in the deviations table.

## 7. Acceptance checklist

- [ ] `web-e2e` CI job (added before Phase 3.2) still green after your CI changes.
- [ ] Images: turbo-pruned, non-root, pinned base, Trivy critical gate passes, SBOM attached, cosign-signed, pushed to GHCR by SHA.
- [ ] Two gateway replicas live: sticky sessions, Redis adapter for control events only, cross-pod fan-out proven, rolling deploy keeps sockets on the other replica.
- [ ] Known limits #6, #7, #8, #9, #10, #11, #12, #13 fixed with tagged tests and moved to "Resolved in Phase 4".
- [ ] CD workflow with an approval gate, signature verification, smoke test and **automatic rollback (demonstrated once with a deliberately bad build)**.
- [ ] Alert rules as code; one alert fired and resolved (screenshot); Loki logs linked from traces; host and container metrics visible; external uptime check on.
- [ ] Renovate/Dependabot, SHA-pinned Actions, `npm audit` gate, CodeQL, `SECURITY.md`, PR template; required-check list handed to the owner.
- [ ] Resilience runs under load (gateway restart, history-writer stop, Redis restart) recorded.
- [ ] Production Compose: only Caddy exposes ports; limits, healthchecks and log rotation on every service.
- [ ] Live HTTPS URL: sign in through production-mode Keycloak, two users moving, sign out returns to the app; cookie flags verified.
- [ ] SSL Labs A or better and security-headers A or better; CSP enforced with no console violations.
- [ ] `TRUST_PROXY=1` behind Caddy, proven.
- [ ] One trace across gateway, Kafka and at least two consumers (screenshot).
- [ ] Three Grafana dashboards provisioned as code with live data (screenshots); Grafana not anonymous.
- [ ] Load test: 1k sockets for 10+ minutes from a separate generator; numbers in `docs/LOAD-TEST.md` and STATUS.
- [ ] `location:batch` verified with the batch-size metric.
- [ ] Backup taken and one restore tested; `docs/RUNBOOK.md` and `docs/DEPLOY.md` written; rollback command tested once.
- [ ] Esri terms checked and recorded; phone checklist handed to the owner.
- [ ] No secrets in git; `.env.example` and `.env.production.example` accurate; all existing gates green.

## 8. Handoff

When done or blocked, post a short report: what was built, what you ran and saw (command and result summaries, not claims), what is not done, what you are unsure about and why, and every deviation from the plan. Update `docs/STATUS.md` with: Phase 4 status, "How to run and verify Phase 4" (exact commands, including deploy, rollback and load test), the files that matter most, new Known Limits, and the load-test numbers. Then stop and wait for the owner. Do not start Phase 5.

**Start by replying with:**
1. The owner decisions D1 to D7 you need confirmed.
2. Environment checks: `docker --version`, `docker buildx version`, Node version, and whether `@confluentinc/kafka-javascript` loads in a `node:22-bookworm-slim` container (and in distroless).
3. Anything in this prompt you think is risky, outdated or will not fit the deadline, with a recommendation.
4. The ordered list of files you plan to create or change.

Then wait for the go-ahead.
