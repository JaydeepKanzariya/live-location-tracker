# Load Test Results (1,000 Concurrent Sockets, §5.9)

Run on **2026-12-22** against the live production stack (`https://app.livetrack.dev`, two gateway
replicas behind Caddy). Procedure: [`infra/loadtest/README.md`](../infra/loadtest/README.md).

## Setup

| Item | Value |
|---|---|
| Target | `https://app.livetrack.dev` (GCP VM `e2-standard-4`, 4 vCPU, Ubuntu 24.04, release `0e8008f`) |
| Load generator | Owner's Windows workstation, a separate machine on a different network from the VM |
| Tools | Artillery 2 (`socketio` engine) for sockets; `e2e-probe.mjs` for end-to-end latency |
| Users | 1,000 real Keycloak users plus 2 probe users, each with a real OIDC Authorization Code + PKCE session |
| Mix | About 10% sharers (one location update every 3 s) and 90% viewers |
| Test-window rate limits | `RATE_LIMIT_AUTH_MAX`, `RATE_LIMIT_HISTORY_MAX`, `RATE_LIMIT_SOCKET_HANDSHAKE_MAX` = `1200`, windows `60000` ms, `OTEL_TRACES_SAMPLER_ARG=1.0` |
| Production limits (restored afterwards) | `30`, `30`, `60`, window `60000` ms, `OTEL_TRACES_SAMPLER_ARG=0.05` |

All 1,000 sockets were connected at the same time. Each virtual user stays connected for 705 s and
the ramp takes 100 s, so the full 1,000 were held for about 605 s (over 10 minutes).

## Results

| Run | Window (IST) | Virtual users | Failed | Updates sent | Ack latency (Artillery) |
|---|---|---|---|---|---|
| Steady 1 | 15:35 to 15:48 | 1,000 | 0 | 23,265 (29/s) | p95 0.9 ms, p99 1.4 ms, max 40.9 ms |
| Spike (0 to 1,000 in 60 s) | 15:54 to 15:56 | 1,000 | 0 | 117 (one per sharer) | p95 1.3 ms, p99 1.6 ms |
| Steady 2 | 16:09 to 16:22 | 1,000 | 0 | 21,855 (27/s) | p95 1.0 ms, p99 1.4 ms, max 23.8 ms |
| Steady 3 (with drills) | 16:38 to 16:51 | 1,000 | 0 | 24,440 (31/s) | p95 0.7 ms, p99 1.0 ms, max 14.9 ms |

**End-to-end latency probe** (sender to receiver through Kafka and the broadcaster, 660 s, run
during steady 1): 217 samples, **p50 108 ms, p95 181 ms, p99 185 ms**, max 191 ms. All 217 acks were
`ok`; no duplicates, no rate limiting, no unavailable, and the receiver had 0 reconnects. The probe
runs from the owner's workstation to GCP, so the figures include that network path.

**Server-side view (Grafana, steady 3):** the sockets split evenly across the replicas (about 480 on
gateway-1 and 521 on gateway-2). The server-side end-to-end p99 stayed near 0.1 s except for the
events noted below. Host CPU peaked at about 80% during ramps and spikes and sat at about 40 to 60%
while holding 1,000 sockets; memory stayed at about 20 to 25% and the root disk at about 18%
(chart readings, approximate).

## Resilience drills (during steady 3, times in IST)

| Drill | Time | Observed |
|---|---|---|
| Gateway replica restart (`gateway-1`) | 16:40:58, command returned in 11 s | gateway-1 drained and restarted; gateway-2 kept serving. The server-side e2e p99 rose to **2.5 s for the minute after the restart** (above the 0.5 s SLO), then returned to about 0.1 s. |
| History writer stopped | 16:43:40 to 16:46:01 (about 2 min 20 s) | The live map was unaffected. Consumer lag for `location-db-writer` grew to a **peak of 2,244 records** (16:46) and was back to 9 within about a minute of the restart. `History Writer Consumer Lag High` fired at 16:45:10 (lag 1,494) and cleared at 16:46:40 (lag 9), 40 s after the restart. |
| Redis restart | 16:48:01, command returned in 2 s | No failed virtual users. A brief e2e p99 bump to 0.37 s (within the 0.5 s SLO). |

### Client recovery after a gateway restart

Artillery's Socket.IO client does **not** reconnect after the server disconnects it (a
server-initiated disconnect is not auto-reconnected by `socket.io-client`, and the gateway closes its
sockets itself while draining, `apps/gateway/src/app.ts`). So after the `gateway-1` restart the
roughly 480 Artillery sockets stayed disconnected, and the accepted-update rate fell from about 31/s
to about 17/s for the rest of the run. Artillery still reported 0 failed users because it counts
emits, not accepted updates. **The drill therefore proves that the gateway drains cleanly and the
other replica keeps serving; it does not prove client recovery.**

Client recovery was checked with the real web client (alice, sharing, in a browser) while both
gateways were restarted one after the other. Prometheus shows the socket moving to the other replica
within about 15 s after each restart (scrape interval 15 s) and the tab returning to **Live**. The
web client has its own reconnect loop with jittered backoff (`apps/web/src/lib/socket.ts`).

## Alerts

All nine rules were `inactive` and healthy after the test, with nothing active. State changes during
the test window (Grafana alert history, times in IST):

- **`History Writer Consumer Lag High`, real alert.** Fired at 16:45:10 during the writer outage
  (lag 1,494) and cleared at 16:46:40 (lag 9). The firing notification reached the webhook receiver
  at 16:45:47.
- **`History Writer Consumer Lag High`, false alarms.** It also reached `Alerting` four more times
  under normal 1,000-socket load, at 15:44:10, 16:12:40, 16:16:10 and 16:50:10, each with only
  **16 to 23 records** of lag (it cleared again within 1 to 3 minutes, and it repeatedly flipped
  between `Pending` and `Normal` for the whole test). The threshold was therefore raised from `10`
  to `200` records (still `for: 1m`) in `infra/grafana/provisioning/alerting/alert-rules.yml`: above
  anything seen in normal bursts and far below the 2,244 reached in a real outage.
- **`Kafka Consumer Group Has No Members` (page severity).** Went `Pending` at 16:44:10 when the
  history writer was stopped and cleared at 16:46:10 when it returned. It never fired: the 2 min
  20 s outage was shorter than the rule's pending period, which is the intended behaviour for a
  short, planned restart.
- **`E2E Latency SLO Burn` (page severity).** Cleared (`Alerting` to `Normal`) at 15:17, before the
  load test started. It did not fire during the test. That earlier alert was not a latency problem: the
  rule divided by `clamp_min(count, 1)`, so with no events in its 2 h window it evaluated to 200 and
  paged on an idle system. It started firing again at 19:42 IST once the test traffic had left the
  window, and was fixed on 2026-12-23 so it only evaluates when the window holds more than 50 events
  (`docs/STATUS.md` item 33).

## Issues found

1. **Artillery crash (tooling).** `engine_socketio.js` registers `once('connect')` and
   `once('error')` against the same callback, so an `error` after a successful connect calls it twice
   and crashes the worker with `Callback was already called`. This happened once, at 16:01, with no
   drill running. The load generator's copy under `infra/loadtest/node_modules` was patched to fire
   the callback once; `npm ci` restores the original. Repository code was not changed.
2. **Leftover test data.** The per-user cleanup erased history for only 50 of 1,002 users, leaving
   5,743 `location_history` rows and 439 `user_last_location` rows for load-test users. These were
   removed with SQL on the VM, together with the 1,002 synthetic `users` rows. The database ended at
   2 users and 22 history rows, the same as before the test. **Follow-up:** make `cleanup-users.mjs`
   also delete `user_last_location` rows and verify the erase count.
3. **End-to-end p99 spike after a gateway restart** (2.5 s for one minute, above the 0.5 s SLO). It
   is limited to the restart window; sustained load stayed at about 0.1 s.

## Cleanup and restore

- `npm run cleanup` deleted 1,002 load-test users from Keycloak and logged out all their sessions;
  local session files were removed.
- Rate limits and `OTEL_TRACES_SAMPLER_ARG` were restored to production values and both gateways were
  recreated and confirmed `healthy`.
