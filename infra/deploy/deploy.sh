#!/usr/bin/env bash
set -euo pipefail

# Production rolling deploy script for Live Location Tracker v1 (§5.8, D6).
# Used identically by `.github/workflows/deploy.yml` and manual SSH deploys.
#
# Usage:
#   bash infra/deploy/deploy.sh <40-char-git-sha> [--no-rollback]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
ENV_FILE="${ENV_FILE:-${REPO_ROOT}/.env.production}"
COMPOSE_FILE="${REPO_ROOT}/infra/compose/docker-compose.prod.yml"
STATE_DIR="${DEPLOY_STATE_DIR:-/var/lib/live-location-tracker}"

TARGET_SHA="${1:-}"
NO_ROLLBACK="${2:-}"

if ! [[ "${TARGET_SHA}" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Usage: $0 <40-char-git-sha> [--no-rollback]" >&2
  exit 1
fi

if [[ ! -f "${ENV_FILE}" ]]; then
  echo "ERROR: ${ENV_FILE} not found (create from .env.production.example with chmod 600)" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
source "${ENV_FILE}"
set +a

export IMAGE_TAG="${TARGET_SHA}"

mkdir -p "${STATE_DIR}"
CURRENT_SHA_FILE="${STATE_DIR}/current_sha"
PREVIOUS_SHA_FILE="${STATE_DIR}/previous_sha"
PREVIOUS_SHA=""
if [[ -f "${CURRENT_SHA_FILE}" ]]; then
  PREVIOUS_SHA="$(tr -d '[:space:]' < "${CURRENT_SHA_FILE}")"
fi

compose() {
  docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" "$@"
}

wait_healthy() {
  local svc="$1"
  local timeout="${2:-120}"
  local elapsed=0
  echo "Waiting for ${svc} to report healthy (timeout ${timeout}s)..."
  while (( elapsed < timeout )); do
    local cid
    cid="$(compose ps -q "${svc}")"
    if [[ -n "${cid}" ]]; then
      local status
      status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "${cid}" 2>/dev/null || echo starting)"
      if [[ "${status}" == "healthy" || "${status}" == "running" ]]; then
        if [[ "${status}" == "healthy" ]]; then
          echo "  ${svc}: healthy (${elapsed}s)"
          return 0
        fi
      fi
    fi
    sleep 3
    elapsed=$((elapsed + 3))
  done
  echo "ERROR: ${svc} did not become healthy within ${timeout}s" >&2
  compose logs --tail=60 "${svc}" || true
  return 1
}

echo "=== Deploying Live Location Tracker SHA ${TARGET_SHA} (previous: ${PREVIOUS_SHA:-none}) ==="

# 1. Verify cosign signatures if cosign is installed on the VM (CI also verifies pre-SSH).
if command -v cosign >/dev/null 2>&1; then
  OWNER_LOWER="$(echo "${GHCR_OWNER}" | tr '[:upper:]' '[:lower:]')"
  REPO_SLUG="${GITHUB_REPOSITORY:-JaydeepKanzariya/live-location-tracker}"
  IDENTITY_REGEX="^https://github\.com/${REPO_SLUG}/\.github/workflows/ci\.yml@refs/heads/main$"
  for svc in gateway history-writer presence-projector caddy keycloak; do
    IMG="ghcr.io/${OWNER_LOWER}/live-location-tracker-${svc}:${TARGET_SHA}"
    echo "Verifying cosign signature for ${IMG}..."
    cosign verify \
      --certificate-identity-regexp "${IDENTITY_REGEX}" \
      --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
      "${IMG}" >/dev/null
  done
fi

# 2. Render gitignored production Keycloak realm JSON (mode 600) and Prometheus TLS probe targets.
bash "${REPO_ROOT}/infra/keycloak/render-prod-realm.sh" "${ENV_FILE}"
cat > "${REPO_ROOT}/infra/observability/tls-targets.yml" <<EOF
- targets:
    - https://${APP_DOMAIN}/readyz
    - https://${AUTH_DOMAIN}/realms/tracker/.well-known/openid-configuration
EOF

# 3. Pull exact SHA-tagged images.
compose pull gateway-1 gateway-2 history-writer presence-projector-1 presence-projector-2 caddy keycloak

# 4. Ensure stateful infrastructure, topics, migrations, observability, and workers are up.
compose up -d timescaledb redis kafka tempo loki prometheus otel-collector alloy grafana kafka-exporter node-exporter cadvisor blackbox-exporter
compose up --exit-code-from kafka-init kafka-init
compose up --exit-code-from db-migrate db-migrate
compose up -d keycloak
wait_healthy keycloak 180

compose up -d history-writer presence-projector-1 presence-projector-2
wait_healthy history-writer 90
wait_healthy presence-projector-1 90
wait_healthy presence-projector-2 90

# 5. Zero-downtime rolling gateway rollout: drain & restart gateway-1, wait healthy, then gateway-2.
echo "Rolling gateway-1 (gateway-2 continues serving live traffic)..."
compose up -d --no-deps --force-recreate gateway-1
wait_healthy gateway-1 90

echo "Rolling gateway-2 (gateway-1 now serving live traffic)..."
compose up -d --no-deps --force-recreate gateway-2
wait_healthy gateway-2 90

# 6. Update Caddy static assets & edge config.
compose up -d --no-deps caddy
sleep 3

# 7. Run read-only post-deploy smoke test; automatically roll back on failure.
echo "Running read-only post-deploy smoke test against https://${APP_DOMAIN}..."
if node "${SCRIPT_DIR}/smoke-test.mjs"; then
  if [[ -n "${PREVIOUS_SHA}" && "${PREVIOUS_SHA}" != "${TARGET_SHA}" ]]; then
    printf '%s\n' "${PREVIOUS_SHA}" > "${PREVIOUS_SHA_FILE}"
  fi
  printf '%s\n' "${TARGET_SHA}" > "${CURRENT_SHA_FILE}"
  # Keep IMAGE_TAG in .env.production aligned for manual `docker compose` commands on the VM.
  if grep -q '^IMAGE_TAG=' "${ENV_FILE}"; then
    sed -i "s/^IMAGE_TAG=.*/IMAGE_TAG=${TARGET_SHA}/" "${ENV_FILE}"
  fi
  echo "=== Deploy succeeded: ${TARGET_SHA} ==="
  exit 0
fi

echo "ERROR: Post-deploy smoke test FAILED for ${TARGET_SHA}!" >&2
if [[ "${NO_ROLLBACK}" != "--no-rollback" && -n "${PREVIOUS_SHA}" && "${PREVIOUS_SHA}" != "${TARGET_SHA}" ]]; then
  echo "=== Initiating automatic rollback to previous SHA ${PREVIOUS_SHA} ===" >&2
  bash "${SCRIPT_DIR}/rollback.sh" "${PREVIOUS_SHA}"
fi
exit 1
