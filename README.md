# Live Location Tracker

Real-time location sharing. Signed-in users share their position from the browser and see every other signed-in user move on a map.

**Kafka is the main path, not an add-on.** Every location update goes browser → Socket.IO → **Kafka** → consumers → browsers. The gateway never sends a location straight back out to other sockets. Another user's marker moves only after the event has been written to Kafka and read back by a consumer. (Your own marker is drawn at once from your GPS fix; the status pill confirms when your update comes back through Kafka.)

[![CI](https://github.com/JaydeepKanzariya/live-location-tracker/actions/workflows/ci.yml/badge.svg)](https://github.com/JaydeepKanzariya/live-location-tracker/actions/workflows/ci.yml)

|                     |                                                           |
| ------------------- | --------------------------------------------------------- |
| **Live app**        | https://app.livetrack.dev (self-registration is off)      |
| **Demo video**      | https://youtu.be/kslLYFHAxE8                              |
| **Repository**      | https://github.com/JaydeepKanzariya/live-location-tracker |
| **Progress record** | [`docs/STATUS.md`](docs/STATUS.md)                        |

![Live map, dark theme](docs/screenshots/phase-3.2/after-01-live-dark-desktop.png)

---

## Contents

- [What it does](#what-it-does)
- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [Project structure](#project-structure)
- [Run it locally](#run-it-locally)
- [Tests and CI](#tests-and-ci)
- [Environment variables](#environment-variables)
- [OIDC auth setup](#oidc-auth-setup)
- [Socket event flow](#socket-event-flow)
- [Kafka event flow](#kafka-event-flow)
- [History writer and write strategy](#history-writer-and-write-strategy)
- [Disconnects, invalid data and duplicates](#disconnects-invalid-data-and-duplicates)
- [Production](#production)
- [Design decisions and trade-offs](#design-decisions-and-trade-offs)
- [Assumptions and limitations](#assumptions-and-limitations)
- [Future work](#future-work)

## What it does

- Sign in with OpenID Connect (Keycloak). Signing out ends the Keycloak session too.
- Share your location, or use **Simulate movement loop** if you are sitting still.
- See every other online user move on a Leaflet map. Stale and disconnected users are removed.
- Replay your own stored history on a timeline, and delete it.
- Dark and light themes, command palette, and a phone layout with a bottom sheet.

## Architecture

```mermaid
flowchart LR
  B[Browser<br/>React + Leaflet + Socket.IO]
  C[Caddy<br/>HTTPS, sticky sessions]
  G[gateway x2<br/>Fastify + Socket.IO]
  KC[Keycloak<br/>OIDC]
  K[(Kafka)]
  R[(Redis)]
  H[history-writer]
  P[presence-projector x2]
  DB[(PostgreSQL<br/>TimescaleDB + PostGIS)]

  B <--> C
  C <--> G
  C <--> KC
  G <--> KC
  G -- "produce, key = userId" --> K
  K -- "one group per gateway: fan-out" --> G
  K -- "group location-db-writer" --> H
  K -- "group presence-projector" --> P
  H --> DB
  P --> R
  G <--> R
  G -- "history API" --> DB
```

Three kinds of consumer read the same events, each with its own offsets:

| Consumer group              | Service            | Purpose                          | Why this group shape                                                         |
| --------------------------- | ------------------ | -------------------------------- | ---------------------------------------------------------------------------- |
| `broadcaster-<INSTANCE_ID>` | each gateway       | push live updates to its sockets | a **unique id per gateway**, so every gateway gets every event (fan-out)     |
| `location-db-writer`        | history-writer     | store history                    | a **shared id**, so Kafka splits the partitions between writers (work queue) |
| `presence-projector`        | presence-projector | who is online, latest position   | a shared id, so replicas split the partitions                                |

They do not depend on each other. If the database is slow or down, the map keeps updating, and the history writer catches up later from its last committed offset.

## Tech stack

| Layer           | Choice                                                                           |
| --------------- | -------------------------------------------------------------------------------- |
| Language        | TypeScript, Node.js ≥ 22.9, npm workspaces + Turborepo                           |
| Gateway         | Fastify 5, Socket.IO 4                                                           |
| Event streaming | Apache Kafka 4 (KRaft), `@confluentinc/kafka-javascript` with a KafkaJS fallback |
| Auth            | OpenID Connect Authorization Code + PKCE (`openid-client` 6), Keycloak 26        |
| Sessions, cache | Redis                                                                            |
| History         | PostgreSQL with TimescaleDB and PostGIS, Drizzle migrations                      |
| Frontend        | React 19, Vite, Leaflet, Zustand, TanStack Query, Tailwind 4, Radix, Motion      |
| Contracts       | Zod schemas shared by server and browser                                         |
| Observability   | OpenTelemetry, Tempo, Prometheus, Loki, Grafana                                  |
| Delivery        | Docker (distroless), Caddy, GitHub Actions, Trivy, CodeQL, gitleaks, cosign      |

## Project structure

```
apps/
  gateway/              OIDC sign-in, Socket.IO, validation, rate limits, producer, broadcaster, history API
  history-writer/       Kafka -> TimescaleDB batch writer, migrations, downsampling, dead-letter topic
  presence-projector/   Kafka -> Redis presence view, compacted last location, stale sweep
  web/                  React app, unit tests, Playwright end-to-end tests
  simulator/            synthetic rider producer (skeleton only; load tests use infra/loadtest)
packages/
  contracts/            Zod schemas for Kafka events and Socket.IO payloads
  config/               typed environment loading with production guards
  kafka/                event bus over the Kafka client, plus an in-memory bus for tests
  observability/        logger with coordinate redaction, metrics, tracing
  tsconfig/             shared TypeScript settings
infra/                  compose (dev and production), Caddy, Keycloak, Grafana, observability, deploy, load test
docs/                   status, deploy guide, runbook, load test, plan
src/ public/ scripts/ test/    the v0 JavaScript prototype, see docs/PROTOTYPE.md
```

## Run it locally

**You need:** Node.js ≥ 22.9 and Docker Desktop.

```bash
git clone https://github.com/JaydeepKanzariya/live-location-tracker.git
cd live-location-tracker
npm install
cp .env.example .env          # defaults match the local Compose stack
npm run v1:infra:up           # Kafka, Kafka UI, Keycloak, Redis, TimescaleDB + PostGIS
npm run v1:build
npm run v1:db:migrate         # one-shot database migration
```

Then use one terminal for each service:

```bash
npm run dev -w @llt/gateway             # API + Socket.IO on :3000
npm run dev -w @llt/presence-projector  # presence and stale sweep
npm run dev -w @llt/history-writer      # Kafka -> TimescaleDB
npm run dev -w @llt/web                 # open http://localhost:5173
```

**Try it with two users.** Sign in as `alice` / `alice` in one window and as `bob` / `bob` in an incognito window. Switch on **Share live location** in both. These accounts exist only in the local development realm.

- Kafka UI at http://localhost:8081 shows the topics, messages and consumer-group lag.
- Stop the history writer for a minute while users share, then start it again. Lag grows and then drains; the map never stops.
- On Windows, `npm run v1:dev` can hang without starting the gateway. Use the separate terminals above.
- Optional map tiles: put `VITE_ARCGIS_API_KEY=<key>` in `apps/web/.env.local` (gitignored). Without it the app uses Esri's older keyless tiles.
- `npm run v1:infra:down` stops the stack.

Geolocation needs a secure context. `http://localhost` counts; any other host needs HTTPS.

## Tests and CI

```bash
npm run v1:format:check && npm run v1:lint && npm run v1:typecheck
npm run v1:test                                        # unit tests, no Docker needed
npm run test:integration -w @llt/gateway               # Testcontainers
npm run test:integration -w @llt/history-writer
npm run test:integration -w @llt/presence-projector
npm run test:stack -w @llt/gateway                     # real Keycloak + Kafka, database outage drill
npm run test:e2e                                       # Playwright: alice and bob through real Keycloak
npm test                                               # v0 prototype tests
```

CI runs on every push and pull request to `main`: format, lint, typecheck, build, unit tests, dependency audit, secret scan, the integration suites, the full-stack suite on both Kafka drivers, the end-to-end suite, an infrastructure smoke test, and a Docker build with a Trivy scan. CodeQL runs separately. On `main`, images are pushed to GHCR with an SBOM and signed with cosign.

## Environment variables

All variables, with comments, are in [`.env.example`](.env.example) (local) and [`.env.production.example`](.env.production.example) (production). They are validated at start-up by [`packages/config`](packages/config/src/index.ts). The main ones:

| Variable                                                  | Purpose                                                                 |
| --------------------------------------------------------- | ----------------------------------------------------------------------- |
| `APP_BASE_URL`                                            | Public URL; the redirect URI is `${APP_BASE_URL}/auth/callback`         |
| `CORS_ALLOWED_ORIGINS`                                    | Origins allowed for the socket handshake and state-changing requests    |
| `TRUST_PROXY`                                             | Proxy hop count behind Caddy; `false` when clients connect directly     |
| `INSTANCE_ID`                                             | Unique per gateway; part of the broadcaster consumer group id           |
| `SESSION_SECRET`, `SESSION_ENCRYPTION_KEY`                | Session signing and refresh-token encryption; must be set in production |
| `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | Identity provider                                                       |
| `KAFKA_BROKERS`, `KAFKA_DRIVER`                           | Brokers, and `confluent` or `kafkajs`                                   |
| `REDIS_URL`, `DATABASE_URL`                               | Redis and TimescaleDB                                                   |
| `LOCATION_*`                                              | Send interval, rate limit, staleness, speed check                       |
| `HISTORY_MIN_DISTANCE_M`, `HISTORY_MIN_INTERVAL_MS`       | History downsampling (10 m, 30 s)                                       |

## OIDC auth setup

**Flow:** Authorization Code with PKCE (`S256`) and a confidential client. The gateway is the OAuth client; the browser never sees a token.

1. `GET /auth/login` creates the `state`, `nonce` and PKCE verifier and redirects to Keycloak.
2. Keycloak redirects back to `GET /auth/callback`. The gateway checks them, exchanges the code and creates a session in Redis.
3. The browser gets only an `HttpOnly`, `SameSite=Lax` session cookie (`__Host-` prefixed and `Secure` in production). Refresh tokens are stored in Redis, encrypted with AES-256-GCM.
4. `GET /auth/me` returns the signed-in user. `POST /auth/logout` ends the local session and the Keycloak session.

**Local setup needs no account.** `npm run v1:infra:up` imports [`infra/keycloak/tracker-realm.json`](infra/keycloak/tracker-realm.json): realm `tracker`, client `location-tracker`, users `alice` and `bob`.

**Production** uses [`tracker-realm.prod.template.json`](infra/keycloak/tracker-realm.prod.template.json): registration off, brute-force protection, a 12-character password policy and HTTPS-only redirect URIs. The admin console is blocked publicly.

**Sockets** are authenticated with the same session cookie during the handshake, with an `Origin` check and a per-IP limit. The `userId` on every event comes from the session. The payload schema is strict, so a client that sends its own `userId` is rejected.

## Socket event flow

| Direction       | Event               | Payload                                                                                | Notes                                                                          |
| --------------- | ------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| server → client | `session:ready`     | `{ user, settings }`                                                                   | timings come from the server                                                   |
| server → client | `presence:snapshot` | list of current positions                                                              | so a new tab is not empty                                                      |
| client → server | `location:update`   | `{ eventId, lat, lng, accuracyM, headingDeg, speedMps, occurredAt, source }` + **ack** | ack: `{ ok, partition, offset }`, `{ ok, duplicate }` or `{ ok: false, code }` |
| client → server | `sharing:stop`      | none                                                                                   | publishes `presence.offline`                                                   |
| server → client | `location:batch`    | list of positions                                                                      | sent **from the Kafka consumer**, batched every 150 ms                         |
| server → client | `user:offline`      | `{ userId, reason }`                                                                   | `stopped`, `disconnected` or `stale`                                           |
| server → client | `auth:expired`      | none                                                                                   | session ended; sign in again                                                   |
| server → client | `server:draining`   | none                                                                                   | the gateway is restarting; the client reconnects                               |

**Send frequency.** The client sends about every 3 s while you move and a heartbeat every 15 s while you stand still. The server allows 1 update per second per user (burst of 3). A peer's marker fades after 25 s without an update and is removed after 35 s.

## Kafka event flow

| Topic                  | Contents                                                | Retention or policy              |
| ---------------------- | ------------------------------------------------------- | -------------------------------- |
| `location-updates`     | `location.updated` events                               | 24 h locally, 72 h in production |
| `presence-events`      | `presence.online`, `presence.offline`, `presence.stale` | time-based                       |
| `user-last-location`   | latest position per user                                | compacted                        |
| `location-updates.dlq` | records that could not be processed, with error headers | 14 days                          |

The message key is the `userId`, so one user's events stay **in order** in one partition while users spread across partitions.

```json
{
  "schemaVersion": 1,
  "type": "location.updated",
  "eventId": "3f0c…",
  "occurredAt": 1764050000000,
  "receivedAt": 1764050000040,
  "userId": "<oidc sub>",
  "displayName": "Alice Rider",
  "position": { "lat": 19.07, "lng": 72.87, "accuracyM": 12, "headingDeg": 90, "speedMps": 1.4 },
  "source": "gps"
}
```

The ack is returned only after Kafka has stored the event. Trace context travels in Kafka headers, so one update can be followed from the socket to the database in Tempo.

## History writer and write strategy

The history writer is a separate service in consumer group `location-db-writer`.

**Why not write to the database inside the socket handler?** 1,000 users sending every 3 s is about 333 writes a second. Writing inline ties map latency to database latency, has no buffer during an outage and stores many near-identical points.

**What it does instead:**

1. Reads **batches** from Kafka and writes each batch in one transaction.
2. **Downsamples:** a point is kept only if the user moved at least 10 m or 30 s have passed.
3. Updates the latest-position row **once per user per batch**.
4. Is **idempotent**: inserts use `ON CONFLICT DO NOTHING` and the latest position only moves forward.
5. **Commits offsets after the database commit**, so a crash replays the batch without duplicating rows.
6. On a database outage it **pauses the partition** and retries with backoff; bad records go to the dead-letter topic.

`location_history` is a TimescaleDB hypertable with one-day chunks, compression after 2 days and 30-day retention. `GET /api/locations/history` returns your own trail as GeoJSON; `DELETE /api/locations/history` erases it.

![History playback](docs/screenshots/phase-3.2/after-09-playback-mid.png)

## Disconnects, invalid data and duplicates

| Case                              | Handling                                                                                  |
| --------------------------------- | ----------------------------------------------------------------------------------------- |
| Unauthenticated socket            | handshake rejected                                                                        |
| Session expires or user signs out | `auth:expired`, socket disconnected on every gateway                                      |
| Malformed or out-of-range data    | rejected by a strict schema; `INVALID_PAYLOAD`                                            |
| Old or future timestamps          | rejected (more than 60 s)                                                                 |
| Impossible jump                   | rejected if the implied speed is over 300 m/s                                             |
| Too many updates                  | per-user rate limit in Redis, shared across tabs and gateways                             |
| Duplicate send                    | `eventId` remembered in Redis; acked as `duplicate` and not published again               |
| Kafka redelivery                  | database unique key; the broadcaster ignores older events                                 |
| Tab closed or network lost        | after a 5 s grace period, `presence.offline` is published if the user has no other socket |
| Gateway or client dies silently   | the stale sweep publishes `presence.stale` after 30 s                                     |
| Bad record on a topic             | sent to the dead-letter topic; the consumer carries on                                    |
| Kafka or Redis unavailable        | ack `UNAVAILABLE`, the client backs off; `/readyz` reports not ready                      |

## Production

The app runs on one GCP VM (4 vCPU, 16 GB) with Docker Compose: Caddy with automatic HTTPS, two gateways, one history writer, two presence projectors, Kafka, Redis, TimescaleDB, Keycloak and the observability stack. Only ports 80 and 443 are public.

- **Deploys** run from a manual, approval-gated GitHub Actions workflow that verifies image signatures, rolls one gateway at a time and **rolls back automatically** on failure (demonstrated on the live system).
- **Load test** with 1,000 concurrent sockets: 0 failed users, end-to-end latency **p50 108 ms, p99 185 ms**. Details and drills: [`docs/LOAD-TEST.md`](docs/LOAD-TEST.md).
- **External checks:** SSL Labs A+, security headers A+, and two uptime monitors.
- **Operations:** nightly database backups with a tested restore, 4 Grafana dashboards and 9 alert rules.

![Grafana live overview](docs/screenshots/phase-4/grafana-1-live-overview.png)

To set up your own copy from nothing, follow the order in [`docs/README.md`](docs/README.md#start-from-scratch).

Guides: [create the VM](docs/GCP-VM.md), [first deploy](docs/DEPLOY.md), [runbook](docs/RUNBOOK.md). Evidence images are in [`docs/screenshots/phase-4/`](docs/screenshots/phase-4/).

## Design decisions and trade-offs

- **Why Kafka?** Location data is high-volume and append-only, and several consumers need it at their own speed. New ones (ETA, geofencing) can be added without touching the gateway.
- **Why not broadcast from the socket handler?** It would save a little latency, but Kafka would become a side-channel. Going through Kafka gives every gateway the same ordered stream.
- **Redis adapter only for control events.** Logout and session expiry cross gateways through Redis; locations travel only through Kafka.
- **Server-side sessions instead of a token in the browser.** No token reaches JavaScript, and logout takes effect at once.
- **One VM, one Kafka broker.** Cheap and simple for a student project, but it is a single point of failure. Production at scale needs 3 brokers with `min.insync.replicas=2`.

## Assumptions and limitations

- Every signed-in user sees every other signed-in user. There are no groups or rider-to-customer pairing.
- **Phones share only while the app is open on screen.** Mobile browsers suspend background tabs; the app catches up on return and says so.
- Tested by hand on desktop Chrome and Android Chrome. **iOS Safari has not been tested.**
- Desktop location comes from Wi-Fi and can be hundreds of metres off. Use **Simulate movement loop** for a demo.
- Kafka runs with replication factor 1, and the observability stack shares the VM.
- Erasing history does not remove events still held in Kafka until retention expires.
- The speed check can reject real movement for up to 60 s after a bad first fix or a long hidden-tab gap.
- The full list, with causes, is under "Known Limits" in [`docs/STATUS.md`](docs/STATUS.md).

## Future work

Viewport-scoped fan-out with H3 cells, Protobuf with a schema registry, multi-broker Kafka, Kubernetes, and a "people near me" view. Effort and reasons for deferring are in [`docs/STATUS.md`](docs/STATUS.md).

---

Visual design rules: [`DESIGN.md`](DESIGN.md) · Security policy: [`SECURITY.md`](SECURITY.md) · All documents: [`docs/README.md`](docs/README.md) · [MIT licence](LICENSE)
