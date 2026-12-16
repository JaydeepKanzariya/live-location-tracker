#!/usr/bin/env bash
set -euo pipefail

# Nightly PostgreSQL/TimescaleDB backup script (§5.8, owner decision A3).
# Backs up BOTH the `tracker` app database and the `keycloak` database to a host directory
# outside Docker volumes, writes SHA-256 checksums, and prunes expired backups.
# Redis and Kafka data are rebuildable from live traffic/DB and do not need snapshots.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
ENV_FILE="${ENV_FILE:-${REPO_ROOT}/.env.production}"
COMPOSE_FILE="${REPO_ROOT}/infra/compose/docker-compose.prod.yml"

set -a
# shellcheck disable=SC1090
source "${ENV_FILE}"
set +a

BACKUP_ROOT="${BACKUP_DIR:-/var/backups/live-location-tracker}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
STAMP="$(date -u +%Y-%m-%d_%H%M%SZ)"
DEST="${BACKUP_ROOT}/${STAMP}"

umask 077
mkdir -p "${DEST}"

compose() {
  docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" "$@"
}

echo "Backing up PostgreSQL databases (${POSTGRES_DB:-tracker}, ${KEYCLOAK_DB_NAME:-keycloak}) to ${DEST}..."

compose exec -T timescaledb \
  pg_dump -U "${POSTGRES_USER}" -d "${POSTGRES_DB:-tracker}" -Fc --no-owner --no-acl \
  > "${DEST}/tracker.dump"

compose exec -T timescaledb \
  pg_dump -U "${POSTGRES_USER}" -d "${KEYCLOAK_DB_NAME:-keycloak}" -Fc --no-owner --no-acl \
  > "${DEST}/keycloak.dump"

(cd "${DEST}" && sha256sum tracker.dump keycloak.dump > SHA256SUMS)
chmod 600 "${DEST}"/*

echo "Pruning backups older than ${RETENTION_DAYS} days under ${BACKUP_ROOT}..."
find "${BACKUP_ROOT}" -mindepth 1 -maxdepth 1 -type d -mtime "+${RETENTION_DAYS}" -exec rm -rf {} +

echo "Backup completed cleanly: ${DEST}"
ls -lh "${DEST}"
