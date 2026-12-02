# Live Location Tracker v1 — Status

## Current Phase
- **Phase 0 (Foundations): DONE 2026-11-26.** Merged to `main`, CI green (run 45692142195, commit `6787cb6`).
- **Phase 1 (Auth + gateway): DONE 2026-12-01.** Review fixes verified, PR #1 merged to `main` (commit `68b83c1`).
- **Phase 2 (Pipelines: history-writer, presence-projector, history API): BUILT & REVIEW FIXES VERIFIED 2026-12-01** on branch `phase-2/pipelines` — **STOPPED FOR OWNER REVIEW** (Phase 3 not started).

---

## Phase 2: Pipelines (`history-writer`, `presence-projector`, gateway pipelines & history API)

### What was built
1. **`apps/history-writer` (consumer group `location-db-writer`):**
   - **Drizzle schema & migrations** (`src/db/schema.ts`, `drizzle/0000_init.sql`, `drizzle/0001_users_erased_at.sql`, `src/db/migrate.ts`): `timescaledb` + `postgis` extensions, `users` (including `erased_at`), `location_history` hypertable (`1 day` chunks, primary key `(user_id, recorded_at, event_id)`, `(user_id, recorded_at DESC)` index, `2 day` compression policy segmented by `user_id`, `30 day` retention policy), `user_last_location` + `GIST(geom)` index. Applied via standalone one-shot command `npm run v1:db:migrate` (never on app boot).
   - **Pure downsampling & collapse planner** (`src/planner.ts`): keeps a point if moved `>= 10 m` or `>= 30 s` elapsed since the last kept point; collapses `user_last_location` to one upsert per user per batch; skips out-of-order older `receivedAt`; never mutates `lastKept` until after DB `COMMIT`.
   - **Transactional batch repository** (`src/repository.ts`): seeds per-user `lastKept` from `location_history` on startup/rebalance/LRU eviction; inserts minimal fallback `users` rows (`ON CONFLICT (id) DO NOTHING`); skips pre-erasure rows (`recorded_at <= users.erased_at`); chunks bulk `INSERT INTO location_history ... ON CONFLICT (user_id, recorded_at, event_id) DO NOTHING` at `<= 1,000` rows per SQL statement; guards `user_last_location` upserts with `WHERE EXCLUDED.recorded_at >= user_last_location.recorded_at`.
   - **Resilient consumer** (`src/writer.ts`): validates every record with `@llt/contracts` (poison messages routed to `location-updates.dlq` without crashing); isolates permanent PostgreSQL row errors (SQLSTATE classes `21`/`22`/`23`) to DLQ while persisting healthy rows in the same batch; bounds per-user downsampling state in a `BoundedLruMap` (`100,000` default cap); commits Kafka offsets strictly **after** Postgres `COMMIT`; pauses the partition on transient DB failures, sends consumer heartbeats every `3 s` while sleeping with exponential backoff + jitter, and resumes on recovery.

2. **`apps/presence-projector` (consumer group `presence-projector`):**
   - **Atomic Redis Lua presence store** (`src/presence-store.ts`): updates `presence:geo` (`GEOADD`), `presence:user:<sub>` hash (`35 s` TTL refreshed per event), and `presence:lastseen` sorted set in one Lua script **only when** `receivedAt >= current receivedAt` (idempotent and out-of-order safe); removes on `presence.offline` or `presence.stale` only if no newer location arrived.
   - **Projector consumer & publish-first sweep** (`src/projector.ts`): consumes `location-updates` and `presence-events` (`autoCommit: false`), skips backlog records older than `LOCATION_STALE_AFTER_MS`, publishes compacted `user-last-location`, commits offsets strictly after Redis + Kafka writes succeed, runs the `5 s` stale sweep (`findStaleUsers` -> publish `presence.stale` per user -> `removeIfNotNewer` after publish succeeds), and sends poison records to DLQ.

3. **Gateway Phase 2 additions (`apps/gateway`):**
   - **Plausibility check** (`src/location/plausibility.ts`, `src/location/pipeline.ts`): Haversine speed check on server `receivedAt` against `loc:last:<sub>` in Redis (`60 s` TTL, `300 m/s` max speed). Rejects teleports with `INVALID_PAYLOAD` and releases the dedupe key before Kafka; writes `loc:last:<sub>` only after Kafka acks.
   - **Cluster-wide `presence:snapshot` & disconnect grace** (`src/presence/presence-reader.ts`, `src/socket/socket-server.ts`): serves live non-stale `PresenceEntry[]` from Redis on socket connect; tracks `presence:sockets:<sub>` (`INCR` on connect, clamped-at-0 Lua `DECR` on disconnect, `1 h` TTL); handles `sharing:stop` (`presence.offline { reason: 'stopped' }`) and the `5 s` disconnect grace timer (`presence.offline { reason: 'disconnected' }` only when `presence:sockets:<sub> == 0`).
   - **Broadcaster `presence-events`** (`src/broadcaster.ts`): consumes `presence-events` alongside `location-updates`, evicts buffered `location:batch` entries for offline/stale users, and emits `user:offline` to `authenticated` sockets.
   - **Users upsert at login & History REST API** (`src/db/postgres.ts`, `src/auth/routes.ts`, `src/history/routes.ts`): fires `users` upsert in the background on OIDC callback raced against a `500 ms` deadline (`query_timeout: 2000`, `statement_timeout: 2000` on the pool; logs `WARN` on failure/timeout and never delays login); adds session-authenticated owner-only `GET /api/locations/history?window=30m` (and `from&to&limit`) returning a valid RFC 7946 GeoJSON `Feature<LineString | null>` (`geometry: null` when `< 2` points), plus Origin-checked `DELETE /api/locations/history` (sets `users.erased_at`, deletes DB rows, clears `loc:last:<sub>`, and publishes a `null` tombstone to `user-last-location`).

4. **Shared contracts, Kafka batch heartbeat, production config guards & CI:**
   - Added `haversineMeters` and `PresenceStaleEventSchema` (`presence.stale`) in `@llt/contracts`.
   - Extended `BatchContext` in `@llt/kafka` with `heartbeat()` wired for both Confluent and KafkaJS batch consumers.
   - Added `LOCATION_MAX_SPEED_MPS`, `LOCATION_LAST_TTL_SEC`, `LOCATION_DISCONNECT_GRACE_MS`, `PRESENCE_USER_TTL_SEC` and production `superRefine` guards rejecting dev defaults and `localhost` for `DATABASE_URL`, `REDIS_URL`, and `KAFKA_BROKERS` across `GatewayEnvSchema`, `HistoryWriterEnvSchema`, and `PresenceProjectorEnvSchema` (33 config tests).
   - Updated `.env.example`, `.gitattributes` (`* text=auto eol=lf`), and `.github/workflows/ci.yml`.

---

### Phase 2 review fixes (applied & verified 2026-12-01)
| # | Review item | Fix | Proof / Test |
|---|---|---|---|
| **A1** | `claimStaleUsers` removed from Redis before `presence.stale` was published; a publish error lost the offline event and aborted remaining stale users | Replaced with read-only `findStaleUsers`; `sweepStale` publishes `presence.stale` **first** per user inside an isolated `try/catch` and calls idempotent `removeIfNotNewer` **after** publish succeeds | `projector.test.ts` (unit: 2nd of 3 fails -> 1st & 3rd emit, 2nd stays sweepable and emits next run) + `presence-projector.integration.test.ts` (real Redis) |
| **A2** | `upsertUser` was awaited on `/auth/callback`, so a hung Postgres could stall login; gateway pool lacked `query_timeout` / `statement_timeout` | `upsertUser` now runs in the background (not awaited on `/auth/callback`), raced against a `500 ms` deadline that logs `WARN`; `GATEWAY_PG_POOL_DEFAULTS` sets `query_timeout: 2_000` and `statement_timeout: 2_000` | `gateway.integration.test.ts` (`DB OUTAGE / HUNG AT LOGIN`: stub whose `upsertUser` never resolves -> login completes in `< 500 ms`) |
| **A3** | Events in Kafka lag could be re-inserted by `history-writer` after `DELETE /api/locations/history` | Implemented `users.erased_at` (`0001_users_erased_at.sql`): `DELETE /api/locations/history` sets `erased_at` inside the delete transaction, and `PostgresHistoryRepository.writeBatch` skips any row with `recorded_at <= erased_at`. Remaining Kafka/active-sharer limits documented under "Known limits" below | `history-writer.integration.test.ts` (`ERASURE MARKER`: write -> delete + set `erased_at` -> replay older event -> `0` rows reappear; newer post-delete event is kept) + `gateway-postgres.integration.test.ts` |
| **B1** | `GET /api/locations/history` returned `LineString` with `0` or `1` coordinates (invalid RFC 7946 GeoJSON) | Returns `geometry: null` when `points.length < 2` while keeping `properties.count` and `properties.timestamps` | `history/routes.test.ts` (`0`, `1`, and `2` points) + `gateway-postgres.integration.test.ts` (`limit=1` and post-delete `0` points) |
| **B2** | Unused `placeholders` scratch loop in `repository.ts` (`insertHistoryChunk`) | Removed dead `placeholders` loop, comment, `params.length = 0`, and `void placeholders` | `history-writer.integration.test.ts` (4/4 passing) |
| **B3** | `lastKept` and `seededUsers` grew unboundedly in `writer.ts` | Replaced both with a single `BoundedLruMap` (`maxTrackedUsers` default `100,000`); evicted users re-seed from `location_history` on their next event | `writer.test.ts` (`maxTrackedUsers: 3` evicts oldest user and re-seeds on return) |
| **B4** | `history-writer` DB backoff loop blocked `eachBatch` without heartbeating | Original 60 s outage run used `confluent` (C thread heartbeats). Running `KAFKA_DRIVER=kafkajs npm run test:stack -w @llt/gateway` before the fix **failed** `phase2-outage` (`141.6 s`, `finalGeoJson === null` after 30 s session timeout). Extended `BatchContext` with `heartbeat()`, called `heartbeat()` every `3 s` during backoff sleeps, and moved `commitOffset` outside the DB retry `try/catch`. Re-ran `test:stack`: **7/7 passed** on both `KAFKA_DRIVER=kafkajs` (`148.10 s`) and `KAFKA_DRIVER=confluent` (`138.86 s`) | `writer.test.ts` (heartbeat count assertion) + live `test:stack` on both drivers |
| **B5** | `skippedOutOfOrder` from `planner.ts` was not accumulated or logged in `writer.ts` | Added `skippedOutOfOrderTotal` counter and `skippedOutOfOrder` debug log field in `writer.ts` (`docs/plan/09` defines no separate Prometheus metric for out-of-order skips) | `writer.test.ts` (`skippedOutOfOrderTotal === 1`) |
| **R2-1** | Permanent PostgreSQL write errors (e.g. SQLSTATE class `22` data exception or `23` integrity constraint violation) were retried forever, blocking the partition | Added `isPermanentDbError` (SQLSTATE classes `21`/`22`/`23`, leaving deadlocks `40P01`/`40001`, shutdowns `57*`, and connection errors transient); single-record batches go straight to DLQ and multi-record batches isolate the offending row(s) to DLQ while persisting healthy rows and advancing offsets | `writer.test.ts` (SQLSTATE classifier + single-row `23514` DLQ/continue + 3-row batch `23503` isolation) |
| **PR2-1** | Cross-topic race between `presence-events` (`presence.offline`) and in-flight `location-updates` could resurrect ghost markers in Redis and `Broadcaster` | Added short-lived per-user offline tombstones (`presence:offline:<sub>`, `120 s` TTL in Redis + bounded in-memory map in `Broadcaster`); both `UPSERT_SCRIPT` and `Broadcaster.onMessage` drop locations with `receivedAt <= offlineAt` and clear the tombstone on a strictly newer location | `projector.test.ts` + `presence-projector.integration.test.ts` (real Redis) + `broadcaster.test.ts` |
| **PR2-2** | `presence:sockets:<sub>` integer counter drifted on >1 h tabs, failed connect increments, or pod crashes | Replaced with a per-user expiring Redis ZSET of `socketId` members (`60 s` lease TTL), refreshed by a `20 s` socket heartbeat; `unregisterSocket` runs only when registration succeeded | `gateway.integration.test.ts` (`SOCKET HEARTBEAT TTL` + `SOCKET FAILED REGISTER` on real Redis) |
| **PR2-3** | Concurrent `DELETE /api/locations/history` and `history-writer` batch could race and leave pre-erase rows; pod-stamped `erased_at` varied across gateway pods | `deleteUserHistory` now stamps `erased_at` with PostgreSQL `now()` (consistent across pods, though pod-vs-DB clock skew remains — see Known limits); `PostgresHistoryRepository.writeBatch` takes `SELECT ... FOR SHARE` on affected `users` rows (`ORDER BY id`) and re-checks `erased_at` inside the `INSERT` source queries | `history-writer.integration.test.ts` (`ERASURE RACE`: both lock orderings interleaved on real TimescaleDB -> `0` rows remain) |
| **PR2-4** | Drizzle schema declared `location_history_user_recorded_idx` ascending vs `DESC` in `0000_init.sql`; `parseTimestamp` accepted 10-digit epoch seconds; `projector.handleBatch` retried from index 0 | Updated `schema.ts` to `table.recordedAt.desc()`; restricted `parseTimestamp` to ISO-8601 or `>= 12`-digit epoch ms; tracked `nextIndex` in `projector.handleBatch` | `history/routes.test.ts` + `projector.test.ts` (`SINK RETRY RESUME`) |
| **D** | CRLF noise in `package-lock.json` and uncommitted Phase 2 work | Added `.gitattributes` (`* text=auto eol=lf`), normalized repository text files and `package-lock.json` to LF (`i/lf w/lf`), and committed Phase 2 in focused conventional commits on `phase-2/pipelines` | `git ls-files --eol` + `git log main..HEAD` |

---

### Phase 2 exit checks and the automated tests that prove each
| Exit check / Plan test | Automated test & verification |
|---|---|
| **1. Replay** (Plan test 3): crash after DB commit before offset commit -> restart -> row count unchanged | `apps/history-writer/src/integration/history-writer.integration.test.ts` (real TimescaleDB 17 via Testcontainers; injects `SimulatedCrashError` between `COMMIT` and `commitOffset`, restarts fresh `HistoryWriter`, replays uncommitted batch, verifies row count stays `2`) |
| **2. DB outage** (Plan test 10): stop Postgres for 60 s while publishing -> no client errors, login still works, all non-downsampled rows arrive on restart | `apps/gateway/src/integration/phase2-outage.stack.integration.test.ts` (stops `llt-v1-timescaledb` for a full `60 s`, sends 5 moved + 2 stationary updates over live Socket.IO with zero client errors, logs Bob in through real Keycloak while DB is stopped, restarts `timescaledb`, verifies exact `6` rows via `/api/locations/history` — verified on both `confluent` and `kafkajs` drivers) |
| **3a. Out-of-order** (Plan test 4): older `receivedAt` does not overwrite presence or `user_last_location` | `planner.test.ts`, `history-writer.integration.test.ts` (real TimescaleDB), `projector.test.ts`, `presence-projector.integration.test.ts` (real Redis Lua) |
| **3b. Stale sweep** (Plan test 8): user inactive `>= 30 s` removed from Redis GEO/hash and `presence.stale` emitted | `projector.test.ts`, `presence-projector.integration.test.ts` (real Redis, including partial-publish-failure retry), `broadcaster.test.ts` (`presence.stale` -> `user:offline`) |
| **3c. Disconnect grace** (Plan test 7): reload within grace = no offline; close last tab = `user:offline` after grace | `apps/gateway/src/integration/gateway.integration.test.ts` (`DISCONNECT GRACE`) |
| **3d. Plausibility**: first fix passes, exact `300 m/s` passes, just over & teleports rejected, Redis error fails open with `WARN` | `plausibility.test.ts`, `pipeline.test.ts`, `gateway.integration.test.ts`, and real Kafka in `stack.integration.test.ts` |
| **4. Kafka UI lag**: `broadcaster-*`, `location-db-writer`, `presence-projector` visible with lag near `0` | `phase2-outage.stack.integration.test.ts` queries `http://localhost:8081/api/clusters/local/consumer-groups/paged` and asserts all three groups exist with `consumerLag <= 2` (`0` after catch-up) |
| **5. Full workspace checks**: build, typecheck, lint, unit, integration, stack, prototype | All green locally (exact counts below) |

---

### How to run and verify Phase 2
```bash
npm install
npm run v1:build && npm run v1:typecheck && npm run v1:lint
npm run v1:test                                             # 185 unit tests across all packages (no Docker)
npm run test:integration -w @llt/history-writer             # Testcontainers: TimescaleDB + PostGIS (5 tests)
npm run test:integration -w @llt/presence-projector         # Testcontainers: Redis 7 (4 tests)
npm run test:integration -w @llt/gateway                    # Testcontainers: Redis 7 + TimescaleDB (57 tests)
npm run v1:infra:up
"C:/Program Files/Git/bin/bash.exe" infra/compose/smoke-test.sh   # (in Git Bash: npm run v1:infra:smoke)
npm run v1:db:migrate                                       # one-shot Drizzle migration (Timescale + PostGIS)
npm run test:stack -w @llt/gateway                          # real Keycloak + Kafka + workers + 60s DB outage + Kafka UI lag (7 tests)
npm test                                                    # untouched v0 prototype safety net (14 tests)
```

### Verified locally on 2026-12-02 after PR #2 review fixes (Windows 11, Node v24.22.1, Docker 29.9.3)
- `npm run v1:build`: **9/9** packages built cleanly.
- `npm run v1:typecheck`: **13/13** tasks passed.
- `npm run v1:lint`: **0 errors, 0 warnings**; Prettier clean on all Phase 2 files.
- `npm run v1:test`: **185/185** unit tests passed (`gateway` 95, `config` 33, `contracts` 21, `history-writer` 13, `kafka` 12, `presence-projector` 7, `observability` 4).
- `test:integration`:
  - `@llt/history-writer`: **5/5** passed (`58.55 s`, real `timescale/timescaledb-ha:pg17`).
  - `@llt/presence-projector`: **4/4** passed (`43.60 s`, real `redis:7-alpine`).
  - `@llt/gateway`: **57/57** passed across 3 files (`101.91 s`, real Redis + real TimescaleDB).
- `npm run v1:db:migrate`: exited `0` (`database migrations applied`).
- `npm run test:stack -w @llt/gateway`:
  - Default `KAFKA_DRIVER=confluent`: **7/7** passed (`138.86 s`).
  - Fallback `KAFKA_DRIVER=kafkajs`: **7/7** passed (`148.10 s`).

---

### Decisions and design notes (Phase 2)
1. **Missing `users` row tolerance in `history-writer`:** Inside each batch transaction before upserting `user_last_location` (`REFERENCES users(id)`), `history-writer` executes `INSERT INTO users (id, issuer, display_name) VALUES ... ON CONFLICT (id) DO NOTHING` with `issuer = 'unknown'`. If a user signed in while Postgres was down or is a synthetic `simulator` rider, history rows are still persisted rather than lost to DLQ, and their next OIDC login fills in the real `issuer`, `email`, and `last_login_at`.
2. **Crash-replay behaviour across restart:** On first sight of a `userId` not in the `BoundedLruMap`, `HistoryWriter` loads the user's latest stored row from `location_history`. After a crash between DB `COMMIT` and Kafka `commitOffset`, the restarted writer loads that latest committed point: earlier points in the replayed batch have `receivedAt < prevKept.receivedAt` and are skipped as out-of-order, while the matching final point is skipped as already kept (and guarded by `ON CONFLICT DO NOTHING`), leaving the row count unchanged (proven by `history-writer.integration.test.ts`).
3. **`/readyz` excludes Postgres on purpose:** Live tracking and OIDC sessions depend on Redis + Kafka, not TimescaleDB. Keeping Postgres out of `/readyz` ensures load balancers do not evict healthy gateway pods during a history-DB maintenance or outage window.

### Known limits
1. **Plausibility check (concurrent updates):** Two concurrent updates from the same user can both read and compare against the same previous `loc:last:<sub>` position before either writes the new one, allowing a near-then-far pair sent simultaneously to bypass the speed check.
2. **Plausibility check (outlier first fix):** If a user's initial accepted GPS fix is an inaccurate outlier, legitimate nearby fixes are rejected as `> 300 m/s` until `loc:last:<sub>` expires (up to `60 s`) or time catches up with the implied distance.
3. **Plausibility check (fail-open on Redis read error):** If reading `loc:last:<sub>` from Redis throws, the pipeline logs at `WARN` and fails open (accepts the update as if there were no previous fix).
4. **Right-to-erasure (`DELETE /api/locations/history`):** `users.erased_at` (stamped with PostgreSQL `now()` and serialized via `FOR SHARE` / `FOR UPDATE` locks) prevents `history-writer` from re-inserting pre-delete events still in Kafka lag (`recorded_at <= erased_at`), and a `null` tombstone clears compacted `user-last-location`; however: (a) if the user stays actively sharing after deleting, subsequent updates (`receivedAt > erased_at`) insert new rows; (b) pre-delete records on `location-updates` remain in Kafka broker log segments until topic retention (`24 h` dev / `72 h` prod) expires; and (c) event `receivedAt` is still stamped on the ingesting gateway pod's clock while `erased_at` uses the Postgres clock, so clock skew between a gateway pod and Postgres could affect events right on the delete boundary.
5. **Stale sweep race (`presence.stale`):** `presence-projector` publishes `presence.stale` between `findStaleUsers` and `removeIfNotNewer`. If a user sends a fresh location update in that narrow instant, `removeIfNotNewer` sees the newer `receivedAt` and skips the Redis removal, while connected clients briefly receive a `user:offline` event that the new location update immediately corrects.
6. **Socket lease heartbeat scaling (`gateway`):** The `20 s` socket lease heartbeat refreshes connected sockets sequentially (one Redis round trip each). At roughly `20k+` concurrent sockets per pod, a single pass could exceed the `60 s` lease TTL and trigger false offlines. Mitigation: pipeline or batch the refreshes.
7. **Mid-heartbeat disconnect race (`gateway`):** A socket that disconnects while a lease heartbeat pass is in flight can be re-registered after its `unregisterSocket` runs; it then lingers up to `60 s` and can suppress `presence.offline` during the `5 s` grace check (the `30 s` `presence-projector` stale sweep still removes the user).
8. **Multi-replica stale sweep deduplication (`presence-projector`):** Multiple `presence-projector` replicas each sweep the shared `presence:lastseen` sorted set and can publish duplicate `presence.stale` events for the same user (idempotent downstream, but a `SET NX PX` leader lock is a planned follow-up).
9. **Partition rebalance cache (`history-writer`):** `userState` (`BoundedLruMap`) is not yet cleared per revoked partition on Kafka rebalance, so a returning partition could reuse a stale `lastKept` until evicted or overwritten.
10. **History REST pool & rate limit (`gateway`):** `GET /api/locations/history` and `DELETE /api/locations/history` currently share the `max: 5` Postgres pool with background login upserts and do not yet enforce a dedicated per-user HTTP rate limit (planned follow-up).

---

## Phase 1 Summary (merged in PR #1)
- Fastify OIDC BFF (`GET /auth/login`, `GET /auth/callback`, `GET /auth/me`, `POST /auth/logout`), PKCE S256, state cookie, safe `returnTo`, Redis sessions (`HMAC` keys, AES-256-GCM encrypted refresh token, `__Host-sid` in prod).
- Socket.IO handshake auth + strict `Origin` allow-list, per-event + periodic `peek` session expiry sweep, `4 KB` max buffer, graceful `server:draining` shutdown.
- `location:update` pipeline (Zod strict validation, clock-skew + max-age checks, `pending`/`done` per-user Redis dedupe, Redis Lua token bucket, idempotent Kafka producer) and per-pod `broadcaster-<INSTANCE_ID>` consumer.

---

## Decisions That Deviate from the Plan
| Area | Plan | Implemented | Why |
|---|---|---|---|
| Package manager | `pnpm` workspaces (ADR-02) | `npm` workspaces (`npm@11.19.1`) | Owner requested `npm`; avoids lockfile conflict with prototype and gives smoother Windows native-addon resolution |
| Kafka UI image | `provectuslabs/kafka-ui:v0.7.2` | `ghcr.io/kafbat/kafka-ui:v1.4.2` | Provectus repo is archived; Kafbat is the active fork with Kafka 4 KRaft support |
| Zod version | Zod 3 syntax in plan snippets | Zod 4 (`^4.0.0`, `z.strictObject`, `z.uuid`) | Current stable version |
| DB writer group ID | `history-writer` in 03/04 docs | `location-db-writer` | Matches `docs/BUILD-PROMPT.md` Non-Negotiable Rule #4 |
| Timings and endpoints | heartbeat 10 s (05); history at `/api/me/history` (06, 07) | heartbeat 15 s; `/api/locations/history` | Frontend Part 2 reconciliation adopted everywhere |

---

## Later (Deferred / Out of Scope for Now)
- `GET /api/presence/near` Redis `GEOSEARCH` endpoint (COULD)
- TimescaleDB `daily_user_stats` continuous aggregate (COULD)
- H3 viewport-scoped fan-out (COULD)
- Protobuf + Schema Registry (COULD)
- History playback timeline scrubber (COULD)
- Kubernetes + Strimzi manifests (COULD)
