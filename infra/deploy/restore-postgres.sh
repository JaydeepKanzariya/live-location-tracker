#!/usr/bin/env bash
set -euo pipefail

# Restores a PostgreSQL/TimescaleDB backup created by `infra/deploy/backup-postgres.sh` (§5.8, B6).
# Requires explicit `--confirm` because restoring overwrites database contents.
#
# - Stops ALL database writers/readers (`gateway-1`, `gateway-2`, `history-writer`, `keycloak`).
# - Wraps the TimescaleDB `tracker` restore in `timescaledb_pre_restore()` / `timescaledb_post_restore()`.
# - Restores the `keycloak` database directly as `${KEYCLOAK_DB_USER}` so table ownership and
#   grants remain intact for Keycloak.
#
# Usage:
#   bash infra/deploy/restore-postgres.sh /var/backups/live-location-tracker/2026-12-20_020000Z --confirm

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
ENV_FILE="${ENV_FILE:-${REPO_ROOT}/.env.production}"
COMPOSE_FILE="${REPO_ROOT}/infra/compose/docker-compose.prod.yml"

BACKUP_PATH="${1:-}"
CONFIRM="${2:-}"

if [[ -z "${BACKUP_PATH}" || "${CONFIRM}" != "--confirm" ]]; then
  echo "Usage: $0 <backup-directory> --confirm" >&2
  exit 1
fi

if [[ ! -f "${BACKUP_PATH}/tracker.dump" || ! -f "${BACKUP_PATH}/keycloak.dump" ]]; then
  echo "ERROR: expected tracker.dump and keycloak.dump in ${BACKUP_PATH}" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
source "${ENV_FILE}"
set +a

TRACKER_DB="${POSTGRES_DB:-tracker}"
KC_DB="${KEYCLOAK_DB_NAME:-keycloak}"
KC_USER="${KEYCLOAK_DB_USER:-keycloak_prod}"

echo "Verifying backup checksums..."
(cd "${BACKUP_PATH}" && sha256sum -c SHA256SUMS)

compose() {
  docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" "$@"
}

echo "Stopping all DB clients (gateway-1, gateway-2, history-writer, keycloak) during restore..."
compose stop gateway-1 gateway-2 history-writer keycloak

echo "Recreating and restoring TimescaleDB database '${TRACKER_DB}'..."
compose exec -T timescaledb psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER}" -d postgres <<SQL
SELECT pg_terminate_backend(pid)
FROM pg_stat_activity
WHERE datname = '${TRACKER_DB}' AND pid <> pg_backend_pid();
DROP DATABASE IF EXISTS "${TRACKER_DB}";
CREATE DATABASE "${TRACKER_DB}" OWNER "${POSTGRES_USER}";
SQL

compose exec -T timescaledb psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER}" -d "${TRACKER_DB}" <<'SQL'
CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE EXTENSION IF NOT EXISTS postgis;
SELECT timescaledb_pre_restore();
SQL

compose exec -T timescaledb \
  pg_restore -U "${POSTGRES_USER}" -d "${TRACKER_DB}" --no-owner --no-acl \
  < "${BACKUP_PATH}/tracker.dump"

compose exec -T timescaledb psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER}" -d "${TRACKER_DB}" <<'SQL'
SELECT timescaledb_post_restore();
ANALYZE;
SQL

echo "Recreating and restoring Keycloak database '${KC_DB}' as owner '${KC_USER}'..."
compose exec -T timescaledb psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER}" -d postgres <<SQL
SELECT pg_terminate_backend(pid)
FROM pg_stat_activity
WHERE datname = '${KC_DB}' AND pid <> pg_backend_pid();
DROP DATABASE IF EXISTS "${KC_DB}";
CREATE DATABASE "${KC_DB}" OWNER "${KC_USER}";
SQL

compose exec -T timescaledb psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER}" -d "${KC_DB}" <<SQL
ALTER SCHEMA public OWNER TO "${KC_USER}";
SQL

# Restore only Keycloak's `public` schema without extension comments so non-superuser
# `${KC_USER}` does not fail on `COMMENT ON EXTENSION timescaledb` inherited from template1.
compose exec -T -e "PGPASSWORD=${KEYCLOAK_DB_PASSWORD}" timescaledb \
  pg_restore -U "${KC_USER}" -d "${KC_DB}" --schema=public --no-comments --no-owner --no-acl --exit-on-error \
  < "${BACKUP_PATH}/keycloak.dump"

echo "Verifying '${KC_USER}' can read restored Keycloak tables..."
compose exec -T -e "PGPASSWORD=${KEYCLOAK_DB_PASSWORD}" timescaledb \
  psql -v ON_ERROR_STOP=1 -U "${KC_USER}" -d "${KC_DB}" -c \
  "SELECT count(*) AS keycloak_realms FROM realm;"

echo "Restarting keycloak, history-writer, gateway-1, and gateway-2..."
compose start keycloak
compose start history-writer gateway-1 gateway-2

echo "Verifying restored tracker row counts..."
compose exec -T timescaledb \
  psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER}" -d "${TRACKER_DB}" -c \
  "SELECT 'users' AS tbl, count(*) FROM users UNION ALL SELECT 'location_history', count(*) FROM location_history;"

echo "Restore completed cleanly. Verify Keycloak login and owner history in the browser."
