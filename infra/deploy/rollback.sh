#!/usr/bin/env bash
set -euo pipefail

# Rolls back production to the previous recorded SHA (or an explicit SHA argument).
# Clears any failed target's *_IMAGE_REF overrides so deploy.sh resolves or loads the
# target SHA's own verified @sha256: digests.
#
# Usage:
#   bash infra/deploy/rollback.sh [40-char-git-sha]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
STATE_DIR="${DEPLOY_STATE_DIR:-/var/lib/live-location-tracker}"
PREVIOUS_SHA_FILE="${STATE_DIR}/previous_sha"

TARGET_SHA="${1:-}"
if [[ -z "${TARGET_SHA}" ]]; then
  if [[ ! -f "${PREVIOUS_SHA_FILE}" ]]; then
    echo "ERROR: no previous_sha recorded at ${PREVIOUS_SHA_FILE}; pass a 40-char SHA explicitly" >&2
    exit 1
  fi
  TARGET_SHA="$(tr -d '[:space:]' < "${PREVIOUS_SHA_FILE}")"
fi

if ! [[ "${TARGET_SHA}" =~ ^[0-9a-f]{40}$ ]]; then
  echo "ERROR: invalid rollback SHA '${TARGET_SHA}'" >&2
  exit 1
fi

echo "=== Rolling back Live Location Tracker to ${TARGET_SHA} ==="
unset GATEWAY_IMAGE_REF HISTORY_WRITER_IMAGE_REF PRESENCE_PROJECTOR_IMAGE_REF CADDY_IMAGE_REF KEYCLOAK_IMAGE_REF

cd "${REPO_ROOT}"
git fetch --quiet origin main || true
git checkout --detach "${TARGET_SHA}"
bash "${SCRIPT_DIR}/deploy.sh" "${TARGET_SHA}" --no-rollback
echo "=== Rollback to ${TARGET_SHA} complete ==="
