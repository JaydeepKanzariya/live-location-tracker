# Load Test Suite (1,000 Concurrent Sockets, §5.9)

Run this suite from a **separate load-generator machine** (small second VM or the owner's local workstation) against the deployed two-gateway production stack (`https://app.<domain>`). Never run the load generator on the same VM as the stack.

## Prerequisites

1. Install dependencies in this standalone folder (uses the committed `package-lock.json`, isolated from root workspaces):
   ```bash
   cd infra/loadtest
   npm ci
   ```
2. Open an SSH tunnel to Keycloak on the VM so `provision-users.mjs` can reach the non-public Admin API (see `docs/RUNBOOK.md` §7):
   ```bash
   ssh -L 18080:<KC_IP>:8080 -N llt@<vm-host>
   ```
3. Because 1,000 real logins, 1,000 Socket.IO handshakes, and cleanup erasure calls originate from one generator IP, temporarily raise the per-IP rate limits in `.env.production` **for the test window only** (record the exact values in `docs/LOAD-TEST.md`), restart gateways, and **restore defaults immediately after cleanup**:
   ```env
   RATE_LIMIT_AUTH_MAX=1200
   RATE_LIMIT_AUTH_WINDOW_MS=60000
   RATE_LIMIT_HISTORY_MAX=1200
   RATE_LIMIT_HISTORY_WINDOW_MS=60000
   RATE_LIMIT_SOCKET_HANDSHAKE_MAX=1200
   RATE_LIMIT_SOCKET_HANDSHAKE_WINDOW_MS=60000
   OTEL_TRACES_SAMPLER_ARG=1.0
   ```

## Step 1 — Provision 1,000 real users + 2 dedicated probe users (no auth backdoor)

```bash
APP_BASE_URL="https://app.<domain>" \
KEYCLOAK_ADMIN_URL="http://127.0.0.1:18080" \
KEYCLOAK_ADMIN_USER="<permanent-admin>" \
KEYCLOAK_ADMIN_PASS="<permanent-admin-password>" \
LOADTEST_USER_COUNT=1000 \
LOADTEST_USER_PASS="<strong-12plus-password>" \
npm run provision
```

This creates `loadtest-0001`..`loadtest-1000` plus dedicated `loadtest-probe-sender` / `loadtest-probe-receiver` in Keycloak, runs the real OIDC Authorization Code + PKCE login flow for each user, and saves gitignored `sessions.csv` (for Artillery `config.payload`), `probe-sessions.json` (for `e2e-probe.mjs`), and `sessions.json` (for cleanup), all mode `600`.

## Step 2 — Run the 10-minute steady-state test + same-machine e2e latency probe

Terminal 1 (same-machine same-clock e2e latency probe using the 2 dedicated probe users):

```bash
APP_BASE_URL="https://app.<domain>" PROBE_DURATION_SEC=660 npm run probe
```

Terminal 2 (1,000 sockets ramping over 100 s and held concurrently for 605 s > 10 min; 1:9 weighted sharers:viewers):

```bash
APP_BASE_URL="https://app.<domain>" npm run steady
```

## Step 3 — Run the 60 s spike test

```bash
APP_BASE_URL="https://app.<domain>" npm run spike
```

## Step 4 — Resilience drills during steady load (§5.9)

While the steady run is active, execute each drill one at a time and record e2e latency, error counts, and recovery time in `docs/LOAD-TEST.md`:

1. **Gateway replica restart:** `docker compose --env-file .env.production -f infra/compose/docker-compose.prod.yml restart gateway-1`
2. **History writer 2-minute stop:** `docker compose ... stop history-writer`, wait 120 s (confirm live map unaffected & lag grows in Grafana), then `start history-writer` (record lag drain time).
3. **Redis restart:** `docker compose ... restart redis` (confirm AOF restores sessions and recovery completes).

## Step 5 — Cleanup & restore production limits

Run cleanup **before** restoring rate limits so per-user `DELETE /api/locations/history` and `POST /auth/logout` complete without hitting 429s:

```bash
APP_BASE_URL="https://app.<domain>" \
KEYCLOAK_ADMIN_URL="http://127.0.0.1:18080" \
KEYCLOAK_ADMIN_USER="<permanent-admin>" \
KEYCLOAK_ADMIN_PASS="<permanent-admin-password>" \
npm run cleanup
```

This erases all load-test `location_history` rows and Redis live presence, logs out all Redis sessions, deletes all `loadtest-*` Keycloak users, and deletes the local session files. On the VM, optionally purge the empty synthetic `users` rows:

```bash
docker compose --env-file .env.production -f infra/compose/docker-compose.prod.yml exec -T timescaledb \
  psql -U "$POSTGRES_USER" -d "${POSTGRES_DB:-tracker}" \
  -c "DELETE FROM users WHERE email LIKE '%@loadtest.invalid';"
```

(Redis `presence:offline:*` tombstones auto-expire in 120 s and `rl:*` buckets expire in 60 s.)

**Known cleanup gaps** (found in the 2026-12-22 run, `docs/LOAD-TEST.md`): the app-side erase removed history for only 50 of 1,002 users, and `user_last_location` rows are not deleted. After `npm run cleanup`, check on the VM that nothing from the test remains and delete it if it does (delete `user_last_location` first, it has a foreign key to `users`):

```bash
docker compose --env-file .env.production -f infra/compose/docker-compose.prod.yml exec -T timescaledb \
  psql -U "$POSTGRES_USER" -d "${POSTGRES_DB:-tracker}" -c "\
  DELETE FROM location_history WHERE user_id IN (SELECT id FROM users WHERE email LIKE '%@loadtest.invalid');\
  DELETE FROM user_last_location WHERE user_id IN (SELECT id FROM users WHERE email LIKE '%@loadtest.invalid');\
  DELETE FROM users WHERE email LIKE '%@loadtest.invalid';"
```

**Known Artillery issue:** `engine_socketio.js` can call its callback twice (`Callback was already called`) when a socket errors after connecting, which crashes the worker. It happened once in a 13-minute run. Artillery sockets also do not reconnect after a server-initiated disconnect, so during the gateway-restart drill the sockets on the restarted gateway stay disconnected and the accepted rate roughly halves; the real web client reconnects (`apps/web/src/lib/socket.ts`).

Finally, restore `RATE_LIMIT_AUTH_MAX=30`, `RATE_LIMIT_HISTORY_MAX=30`, `RATE_LIMIT_SOCKET_HANDSHAKE_MAX=60`, and `OTEL_TRACES_SAMPLER_ARG=0.05` in `.env.production` and roll the gateways.
