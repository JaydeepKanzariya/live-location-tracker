# Operations Runbook (Live Location Tracker v1)

All commands assume SSH as `llt` on the production VM inside `/opt/live-location-tracker`. How to create that VM and connect to it from your PC: [`docs/GCP-VM.md`](GCP-VM.md).

```bash
export COMPOSE="docker compose --env-file .env.production -f infra/compose/docker-compose.prod.yml"
```

---

## 1. Deploy a Verified Release SHA

Preferred path: **GitHub Actions → Deploy to Production → Run workflow** (enforces owner approval gate + cosign verification).

Manual fallback on the VM:
```bash
cd /opt/live-location-tracker
git fetch origin main
git checkout --detach <40-char-sha>
bash infra/deploy/deploy.sh <40-char-sha>
```
`deploy.sh` verifies cosign signatures, renders the prod Keycloak realm JSON, runs `kafka-init` and `db-migrate`, restarts `gateway-1` then `gateway-2` one at a time (zero-downtime drain), runs the read-only smoke test, and **automatically rolls back** to the previous SHA if any step after the image pull fails (a service that does not become healthy within its timeout, a migration, or the smoke test). The job then still ends red on purpose, so a failed deploy cannot be mistaken for a successful one.

**Config-only changes need a manual restart.** A deploy only recreates containers whose image or compose config changed. Grafana reads its provisioning files (dashboards, alert rules) at startup, so after a deploy that touches `infra/grafana/**` run:
```bash
$COMPOSE restart grafana
```

---

## 2. Roll Back to Previous Release

```bash
bash infra/deploy/rollback.sh
# Or roll back to an explicit SHA:
bash infra/deploy/rollback.sh <previous-40-char-sha>
```
The automatic rollback was demonstrated on production on 2026-12-23 with a deliberately bad gateway build (`docs/STATUS.md` item 31, screenshots in `docs/screenshots/phase-4/rollback-*.png`).

Check currently deployed and previous SHA:
```bash
cat /var/lib/live-location-tracker/current_sha
cat /var/lib/live-location-tracker/previous_sha
```

---

## 3. Restart One Service Safely

- **Gateway replica (zero-downtime):**
  ```bash
  $COMPOSE restart gateway-1
  # Wait until gateway-1 is healthy before restarting gateway-2:
  docker inspect --format '{{.State.Health.Status}}' $($COMPOSE ps -q gateway-1)
  $COMPOSE restart gateway-2
  ```
  Each gateway sets `/readyz` to `503`, emits `server:draining` strictly to its own local sockets (`io.local`), and drains over 10 s while the other replica keeps serving live traffic.

- **History writer / Presence projector:**
  ```bash
  $COMPOSE restart history-writer
  $COMPOSE restart presence-projector-1
  ```
  `history-writer` pauses/resumes cleanly without affecting live map fan-out; `presence-projector-1` releases its Redis stale-sweep leader lock immediately on `SIGTERM` so `presence-projector-2` takes over.

---

## 4. Rotate Secrets

1. Edit `/opt/live-location-tracker/.env.production` (`chmod 600`):
   - `SESSION_SECRET`: rotating invalidates existing sessions (users sign in again). Roll `gateway-1` then `gateway-2`.
   - `SESSION_ENCRYPTION_KEY`: rotating invalidates encrypted refresh tokens stored in existing Redis sessions (users sign in again).
   - `OIDC_CLIENT_SECRET`: update the `location-tracker` client with the admin CLI (§7, the web UI is not reachable) AND `.env.production`, then roll `gateway-1` and `gateway-2`.
   - `REDIS_PASSWORD`: update `.env.production`, restart `redis`, then roll `gateway-1`, `gateway-2`, `presence-projector-1`, `presence-projector-2`.
   - `POSTGRES_PASSWORD` / `KEYCLOAK_DB_PASSWORD`: run `ALTER ROLE ... PASSWORD '...'` inside `timescaledb`, update `.env.production`, then restart dependent services.
   - `ARCGIS_API_KEY`: update `.env.production`, then run `$COMPOSE up -d --no-deps caddy` (runtime-injected via `/runtime-config.js`; no image rebuild required).
2. Never echo secrets to shell history (`set +o history` or edit with `nano`/`vim`).

---

## 5. Backups & Restore

- **Run manual backup:**
  ```bash
  bash infra/deploy/backup-postgres.sh
  ```
- **Verify backup checksums:**
  ```bash
  (cd /var/backups/live-location-tracker/<timestamp> && sha256sum -c SHA256SUMS)
  ```
- **Restore from backup (requires `--confirm`):**
  ```bash
  bash infra/deploy/restore-postgres.sh /var/backups/live-location-tracker/<timestamp> --confirm
  ```
- Redis and Kafka are rebuildable and are not backed up.

---

## 6. Inspect Kafka Consumer Groups & Lag

- **Grafana:** `https://grafana.<domain>` → **Kafka** dashboard (`kafka_consumergroup_lag`, `kafka_consumergroup_members`).
- **CLI on VM:**
  ```bash
  $COMPOSE exec kafka /opt/kafka/bin/kafka-consumer-groups.sh \
    --bootstrap-server kafka:29092 --list

  $COMPOSE exec kafka /opt/kafka/bin/kafka-consumer-groups.sh \
    --bootstrap-server kafka:29092 --describe --group location-db-writer
  ```
  Verify only `broadcaster-gateway-1`, `broadcaster-gateway-2`, `location-db-writer`, and `presence-projector` appear (no orphan groups after redeploys, `#13`).

---

## 7. Access Keycloak Admin Console (Blocked Publicly)

Caddy returns `403` for `https://auth.<domain>/admin/*` and `/realms/master*`. The admin **web UI cannot be used through an SSH tunnel**: Keycloak builds its redirects from `KC_HOSTNAME=https://auth.<domain>`, so the browser is sent to the blocked public `/admin/` URL and shows *Forbidden*. Use the admin CLI inside the container instead (it talks to Keycloak on its own port and never goes through Caddy):

```bash
KC="$COMPOSE exec keycloak /opt/keycloak/bin/kcadm.sh"
# Log in (prompts for the password; do not put it on the command line)
$COMPOSE exec -it keycloak /opt/keycloak/bin/kcadm.sh config credentials \
  --server http://localhost:8080 --realm master --user <admin-user>
$KC get users -r master --fields username,enabled
```

Create a permanent admin and remove the bootstrap one (`docs/DEPLOY.md` §5 has the full sequence):
```bash
$KC create users -r master -s username=<new-admin> -s enabled=true
$COMPOSE exec -it keycloak /opt/keycloak/bin/kcadm.sh set-password -r master --username <new-admin>
$KC add-roles -r master --uusername <new-admin> --rolename admin
```
Store the new password in a password manager, not in a file or shell history.

### Find the admin username
If you do not remember it, this read-only query lists the admin accounts (names only):
```bash
$COMPOSE exec -T timescaledb sh -c 'psql -U "$POSTGRES_USER" -d "$KEYCLOAK_DB_NAME"' <<'SQL'
select u.username from user_entity u join realm r on r.id = u.realm_id where r.name = 'master';
SQL
```

### Manage app users (realm `tracker`)
Self-registration is off in production, so accounts are created here. Log in with `config credentials` first (above); `No server specified` means you have not, or the login expired. Run one line at a time.
```bash
# Create a user, then set the password (prompted; at least 12 characters with upper, lower and a digit)
$KC create users -r tracker -s username=<name> -s enabled=true -s firstName=<First> -s lastName=<Last> -s email=<name>@example.com -s emailVerified=true
$COMPOSE exec -it keycloak /opt/keycloak/bin/kcadm.sh set-password -r tracker --username <name>

# List users
$KC get users -r tracker --fields username,firstName,lastName,enabled

# Change the display name (the user must sign out and in again) or delete the user
ID=$($KC get users -r tracker -q username=<name> --fields id --format csv --noquotes | tr -d '\r')
$KC update users/$ID -r tracker -s firstName=<First> -s lastName=<Last>
$KC delete users/$ID -r tracker
```
Replace each `<...>` including the angle brackets. Never write a password into a file in this repository.

---

## 8. Observability Locations

| Signal | Where to inspect |
|---|---|
| **Dashboards** | `https://grafana.<domain>` → folder **Live Location Tracker**: `Live Overview`, `Kafka`, `History Pipeline`, `Host & Containers` |
| **Distributed traces** | Grafana → **Explore → Tempo** (search by service `gateway`, `history-writer`, `presence-projector`; click any span → **Logs for this span** jumps to correlated Loki logs via `trace_id`) |
| **Container logs** | Grafana → **Explore → Loki** (`{compose_service="gateway-1"}`), or `$COMPOSE logs --tail=200 <service>` |
| **Alerts** | Grafana → **Alerting → Alert rules** (`live-location-tracker-slo-and-infra`, 9 rules provisioned as code) |
| **Container-level metrics** | cAdvisor runs and is scraped, but on the production VM (Docker 29 with the containerd image store) it only exports host and systemd cgroups, not per-container series (`docs/STATUS.md` item 32, upstream google/cadvisor#3643). The Host dashboard therefore shows per-process memory and CPU from each service's own `process_*` metrics; use `docker stats` for a live per-container view |
| **Internal `/metrics`** | Scraped internally by Prometheus only (`gateway-1:9464`, `gateway-2:9464`, `history-writer:9465`, `presence-projector-1/2:9466`); blocked at Caddy (`404`) |
