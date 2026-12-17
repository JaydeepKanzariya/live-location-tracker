#!/usr/bin/env bash
set -Eeuo pipefail

# Production rolling deploy script for Live Location Tracker v1 (§5.8, D6).
# Used identically by `.github/workflows/deploy.yml` and manual SSH deploys.
#
# - Does not require Node.js on the VM host (B1): runs helper JS in pinned Node container.
# - Verifies cosign signatures & deploys by immutable `@sha256:` digest (S7).
# - Routes ANY failure after image pull (`kafka-init`, `db-migrate`, `wait_healthy`,
#   or `smoke-test.mjs`) through a single automatic rollback path (B2).
#
# Usage:
#   bash infra/deploy/deploy.sh <40-char-git-sha> [--no-rollback]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
ENV_FILE="${ENV_FILE:-${REPO_ROOT}/.env.production}"
COMPOSE_FILE="${REPO_ROOT}/infra/compose/docker-compose.prod.yml"
STATE_DIR="${DEPLOY_STATE_DIR:-/var/lib/live-location-tracker}"
NODE_TOOL_IMAGE="node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb"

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

ROLLBACK_ARMED=0
CURRENT_STEP="init"

handle_failure() {
  local exit_code="$1"
  local failed_line="$2"
  trap - ERR
  echo "ERROR: Deploy of ${TARGET_SHA} failed during '${CURRENT_STEP}' (line ${failed_line}, exit ${exit_code})!" >&2
  if [[ "${ROLLBACK_ARMED}" -eq 1 && "${NO_ROLLBACK}" != "--no-rollback" && -n "${PREVIOUS_SHA}" && "${PREVIOUS_SHA}" != "${TARGET_SHA}" ]]; then
    echo "=== Initiating automatic rollback to previous SHA ${PREVIOUS_SHA} ===" >&2
    bash "${SCRIPT_DIR}/rollback.sh" "${PREVIOUS_SHA}"
  elif [[ "${ROLLBACK_ARMED}" -eq 1 && "${NO_ROLLBACK}" != "--no-rollback" ]]; then
    echo "NOTE: No distinct previous SHA recorded; automatic rollback skipped." >&2
  fi
  exit 1
}
trap 'handle_failure $? ${LINENO}' ERR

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
      if [[ "${status}" == "healthy" ]]; then
        echo "  ${svc}: healthy (${elapsed}s)"
        return 0
      fi
      if [[ "${status}" == "exited" || "${status}" == "dead" ]]; then
        echo "ERROR: ${svc} container exited unexpectedly (status: ${status})" >&2
        compose logs --tail=60 "${svc}" || true
        return 1
      fi
    fi
    sleep 3
    elapsed=$((elapsed + 3))
  done
  echo "ERROR: ${svc} did not become healthy within ${timeout}s" >&2
  compose logs --tail=60 "${svc}" || true
  return 1
}

service_ref_var() {
  case "$1" in
    gateway) echo "GATEWAY_IMAGE_REF" ;;
    history-writer) echo "HISTORY_WRITER_IMAGE_REF" ;;
    presence-projector) echo "PRESENCE_PROJECTOR_IMAGE_REF" ;;
    caddy) echo "CADDY_IMAGE_REF" ;;
    keycloak) echo "KEYCLOAK_IMAGE_REF" ;;
    *) echo "ERROR: unknown service '$1'" >&2; return 1 ;;
  esac
}

echo "=== Deploying Live Location Tracker SHA ${TARGET_SHA} (previous: ${PREVIOUS_SHA:-none}) ==="

# 1. Verify cosign signatures and pin every service image to its verified @sha256: digest (S7).
CURRENT_STEP="verify-and-pin-digests"
OWNER_LOWER="$(echo "${GHCR_OWNER}" | tr '[:upper:]' '[:lower:]')"
REPO_SLUG="${GITHUB_REPOSITORY:-JaydeepKanzariya/live-location-tracker}"
IDENTITY_REGEX="^https://github\.com/${REPO_SLUG}/\.github/workflows/ci\.yml@refs/heads/main$"
DIGESTS_FILE="${STATE_DIR}/digests_${TARGET_SHA}.env"

# Load cached digests from a previous verified deploy of TARGET_SHA (e.g. during rollback) if not passed in.
if [[ -f "${DIGESTS_FILE}" && -z "${GATEWAY_IMAGE_REF:-}" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "${DIGESTS_FILE}"
  set +a
fi

if command -v cosign >/dev/null 2>&1; then
  tmp_digests="${DIGESTS_FILE}.tmp.$$"
  : > "${tmp_digests}"
  for svc in gateway history-writer presence-projector caddy keycloak; do
    ref_var="$(service_ref_var "${svc}")"
    current_ref="${!ref_var:-}"
    if [[ -n "${current_ref}" ]]; then
      if ! [[ "${current_ref}" =~ ^@sha256:[0-9a-f]{64}$ ]]; then
        echo "ERROR: invalid digest ref for ${svc}: ${current_ref}" >&2
        rm -f "${tmp_digests}"
        exit 1
      fi
      IMG="ghcr.io/${OWNER_LOWER}/live-location-tracker-${svc}${current_ref}"
    else
      IMG="ghcr.io/${OWNER_LOWER}/live-location-tracker-${svc}:${TARGET_SHA}"
    fi
    echo "Verifying cosign signature for ${IMG}..."
    verified_json="$(cosign verify \
      --certificate-identity-regexp "${IDENTITY_REGEX}" \
      --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
      "${IMG}")"
    digest="$(printf '%s' "${verified_json}" | jq -r '.[0].critical.image["docker-manifest-digest"]')"
    if ! [[ "${digest}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
      echo "ERROR: could not extract verified digest for ${svc}" >&2
      rm -f "${tmp_digests}"
      exit 1
    fi
    export "${ref_var}=@${digest}"
    printf '%s=@%s\n' "${ref_var}" "${digest}" >> "${tmp_digests}"
  done
  mv -f "${tmp_digests}" "${DIGESTS_FILE}"
  chmod 600 "${DIGESTS_FILE}"
else
  # When CI invokes deploy.sh over SSH, deploy.yml verifies cosign signatures and passes all
  # five *_IMAGE_REF=@sha256:... variables. Validate any provided refs and persist them for rollback.
  tmp_digests="${DIGESTS_FILE}.tmp.$$"
  : > "${tmp_digests}"
  all_pinned=1
  for svc in gateway history-writer presence-projector caddy keycloak; do
    ref_var="$(service_ref_var "${svc}")"
    current_ref="${!ref_var:-}"
    if [[ -n "${current_ref}" ]]; then
      if ! [[ "${current_ref}" =~ ^@sha256:[0-9a-f]{64}$ ]]; then
        echo "ERROR: invalid digest ref for ${svc}: ${current_ref}" >&2
        rm -f "${tmp_digests}"
        exit 1
      fi
      printf '%s=%s\n' "${ref_var}" "${current_ref}" >> "${tmp_digests}"
    else
      all_pinned=0
    fi
  done
  if [[ "${all_pinned}" -eq 1 ]]; then
    mv -f "${tmp_digests}" "${DIGESTS_FILE}"
    chmod 600 "${DIGESTS_FILE}"
  else
    rm -f "${tmp_digests}"
    echo "WARNING: cosign not installed on VM and no pre-verified digest refs provided; pulling by :${TARGET_SHA} tag." >&2
  fi
fi

# 2. Render gitignored production Keycloak realm JSON (containerized Node, uid 1000 readable)
#    and Prometheus TLS probe targets.
CURRENT_STEP="render-realm-and-targets"
bash "${REPO_ROOT}/infra/keycloak/render-prod-realm.sh" "${ENV_FILE}"
cat > "${REPO_ROOT}/infra/observability/tls-targets.yml" <<EOF
- targets:
    - https://${APP_DOMAIN}/readyz
    - https://${AUTH_DOMAIN}/realms/tracker/.well-known/openid-configuration
EOF

# 3. Pull verified digest-pinned images (failures before mutating containers need no rollback).
CURRENT_STEP="compose-pull"
compose pull gateway-1 gateway-2 history-writer presence-projector-1 presence-projector-2 caddy keycloak

# Arm automatic rollback from this point forward: any container, migration, healthcheck,
# or smoke-test failure rolls back to PREVIOUS_SHA (B2).
ROLLBACK_ARMED=1

# 4. Ensure stateful infrastructure, topics, migrations, observability, and workers are up.
CURRENT_STEP="stateful-infra-and-observability"
compose up -d timescaledb redis kafka tempo loki prometheus otel-collector alloy grafana kafka-exporter node-exporter cadvisor blackbox-exporter

CURRENT_STEP="kafka-init"
compose up --exit-code-from kafka-init kafka-init

CURRENT_STEP="db-migrate"
compose up --exit-code-from db-migrate db-migrate

CURRENT_STEP="keycloak-rollout"
compose up -d keycloak
wait_healthy keycloak 180

CURRENT_STEP="workers-rollout"
compose up -d history-writer presence-projector-1 presence-projector-2
wait_healthy history-writer 90
wait_healthy presence-projector-1 90
wait_healthy presence-projector-2 90

# 5. Zero-downtime rolling gateway rollout: drain & restart gateway-1, wait healthy, then gateway-2.
CURRENT_STEP="gateway-1-rollout"
echo "Rolling gateway-1 (gateway-2 continues serving live traffic)..."
compose up -d --no-deps --force-recreate gateway-1
wait_healthy gateway-1 90

CURRENT_STEP="gateway-2-rollout"
echo "Rolling gateway-2 (gateway-1 now serving live traffic)..."
compose up -d --no-deps --force-recreate gateway-2
wait_healthy gateway-2 90

# 6. Update Caddy static assets & edge config.
CURRENT_STEP="caddy-rollout"
compose up -d --no-deps caddy
wait_healthy caddy 60

# 7. Run read-only post-deploy smoke test inside the pinned Node container (no host Node needed, B1).
CURRENT_STEP="post-deploy-smoke-test"
echo "Running read-only post-deploy smoke test against https://${APP_DOMAIN}..."
docker run --rm --network host \
  -v "${SCRIPT_DIR}/smoke-test.mjs:/smoke-test.mjs:ro" \
  -e APP_DOMAIN \
  -e AUTH_DOMAIN \
  -e SMOKE_RUN_PLAYWRIGHT="${SMOKE_RUN_PLAYWRIGHT:-false}" \
  -e DEMO_ALICE_PASSWORD="${DEMO_ALICE_PASSWORD:-}" \
  "${NODE_TOOL_IMAGE}" \
  node /smoke-test.mjs

# Deploy succeeded — disarm rollback trap and record state.
ROLLBACK_ARMED=0
trap - ERR

if [[ -n "${PREVIOUS_SHA}" && "${PREVIOUS_SHA}" != "${TARGET_SHA}" ]]; then
  printf '%s\n' "${PREVIOUS_SHA}" > "${PREVIOUS_SHA_FILE}"
fi
printf '%s\n' "${TARGET_SHA}" > "${CURRENT_SHA_FILE}"

# Keep IMAGE_TAG in .env.production aligned for manual `docker compose` commands on the VM.
if grep -q '^IMAGE_TAG=' "${ENV_FILE}"; then
  sed -i "s/^IMAGE_TAG=.*/IMAGE_TAG=${TARGET_SHA}/" "${ENV_FILE}"
fi

echo "=== Deploy succeeded: ${TARGET_SHA} ==="
