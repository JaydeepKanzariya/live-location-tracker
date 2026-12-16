# Load Test Suite (1,000 Concurrent Sockets, §5.9)

Run this suite from a **separate load-generator machine** (small second VM or the owner's local workstation) against the deployed two-gateway production stack (`https://app.<domain>`). Never run the load generator on the same VM as the stack.

## Prerequisites

1. Install dependencies in this standalone folder (isolated from root workspaces):
   ```bash
   cd infra/loadtest
   npm install
   ```
2. Open an SSH tunnel to Keycloak on the VM so `provision-users.mjs` can reach the non-public Admin API:
   ```bash
   ssh -L 18080:127.0.0.1:8080 -N <user>@<vm-host>
   ```
   (On the VM, temporarily forward to the container or run `docker exec` if needed; see `docs/RUNBOOK.md` §Keycloak Admin Tunnel.)
3. Because 1,000 real logins and 1,000 Socket.IO handshakes originate from one generator IP, temporarily raise the per-IP rate limits in `.env.production` **for the test window only** (record the exact values in `docs/LOAD-TEST.md`), restart gateways, and **restore defaults immediately after the run**:
   ```env
   RATE_LIMIT_AUTH_MAX=1200
   RATE_LIMIT_AUTH_WINDOW_MS=60000
   RATE_LIMIT_SOCKET_HANDSHAKE_MAX=1200
   RATE_LIMIT_SOCKET_HANDSHAKE_WINDOW_MS=60000
   OTEL_TRACES_SAMPLER_ARG=1.0
   ```

## Step 1 — Provision 1,000 real users & sessions (no auth backdoor)

```bash
APP_BASE_URL="https://app.<domain>" \
KEYCLOAK_ADMIN_URL="http://127.0.0.1:18080" \
KEYCLOAK_ADMIN_USER="<permanent-admin>" \
KEYCLOAK_ADMIN_PASS="<permanent-admin-password>" \
LOADTEST_USER_COUNT=1000 \
LOADTEST_USER_PASS="<strong-12plus-password>" \
npm run provision
```

This creates `loadtest-0001`..`loadtest-1000` in Keycloak, executes the real OIDC Authorization Code + PKCE login flow for each user, and saves `sessions.json` (`chmod 600`, gitignored).

## Step 2 — Run the 10-minute steady-state test + same-machine e2e latency probe

Terminal 1 (same-machine same-clock e2e latency probe):

```bash
APP_BASE_URL="https://app.<domain>" PROBE_DURATION_SEC=660 npm run probe
```

Terminal 2 (1,000 sockets, 100 sharers at 3 s intervals, 10+ min hold):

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

```bash
KEYCLOAK_ADMIN_URL="http://127.0.0.1:18080" \
KEYCLOAK_ADMIN_USER="<permanent-admin>" \
KEYCLOAK_ADMIN_PASS="<permanent-admin-password>" \
npm run cleanup
```

Then restore `RATE_LIMIT_AUTH_MAX=30`, `RATE_LIMIT_SOCKET_HANDSHAKE_MAX=60`, and `OTEL_TRACES_SAMPLER_ARG=0.05` in `.env.production` and roll the gateways.
