#!/usr/bin/env bash
set -euo pipefail

# Restores a PostgreSQL/TimescaleDB backup created by `infra/deploy/backup-postgres.sh` (§5.8).
# Requires explicit `--confirm` because restoring overwrites database contents.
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

echo "Verifying backup checksums..."
(cd "${BACKUP_PATH}" && sha256sum -c SHA256SUMS)

compose() {
  docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" "$@"
}

echo "Stopping writers (history-writer, keycloak) during restore..."
compose stop history-writer keycloak

echo "Restoring ${POSTGRES_DB:-tracker}..."
compose exec -T timescaledb \
  pg_restore -U "${POSTGRES_USER}" -d "${POSTGRES_DB:-tracker}" --clean --if-exists --no-owner --no-acl \
  < "${BACKUP_PATH}/tracker.dump"

echo "Restoring ${KEYCLOAK_DB_NAME:-keycloak}..."
compose exec -T timescaledb \
  pg_restore -U "${POSTGRES_USER}" -d "${KEYCLOAK_DB_NAME:-keycloak}" --clean --if-exists --no-owner --no-acl \
  < "${BACKUP_PATH}/keycloak.dump"

echo "Restarting keycloak and history-writer..."
compose start keycloak history-writer

echo "Verifying restored row counts..."
compose exec -T timescaledb \
  psql -U "${POSTGRES_USER}" -d "${POSTGRES_DB:-tracker}" -c \
  "SELECT 'users' AS tbl, count(*) FROM users UNION ALL SELECT 'location_history', count(*) FROM location_history;"

echo "Restore completed cleanly."
