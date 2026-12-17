#!/usr/bin/env bash
set -euo pipefail

# Renders `infra/keycloak/tracker-realm.prod.json` (gitignored) from
# `infra/keycloak/tracker-realm.prod.template.json` using values from `.env.production`.
# Runs Node inside the digest-pinned `node:22-bookworm-slim` container so the VM host does
# not need Node.js installed (B1), and ensures uid 1000 (Keycloak) can read the file without
# exposing world-read permissions (S8). Never commit the rendered file.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
ENV_FILE="${1:-${REPO_ROOT}/.env.production}"
TEMPLATE_FILE="${SCRIPT_DIR}/tracker-realm.prod.template.json"
OUTPUT_FILE="${2:-${SCRIPT_DIR}/tracker-realm.prod.json}"
NODE_TOOL_IMAGE="node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070"

if [[ ! -f "${ENV_FILE}" ]]; then
  echo "ERROR: env file not found: ${ENV_FILE}" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
source "${ENV_FILE}"
set +a

for var in APP_DOMAIN OIDC_CLIENT_SECRET DEMO_ALICE_PASSWORD DEMO_BOB_PASSWORD; do
  if [[ -z "${!var:-}" ]]; then
    echo "ERROR: required variable ${var} is empty in ${ENV_FILE}" >&2
    exit 1
  fi
done

if [[ "${APP_DOMAIN}" == *"localhost"* || "${APP_DOMAIN}" == *"127.0.0.1"* ]]; then
  echo "ERROR: APP_DOMAIN must not be localhost in production" >&2
  exit 1
fi

if [[ "${OIDC_CLIENT_SECRET}" == "location-tracker-secret" || "${DEMO_ALICE_PASSWORD}" == "alice" || "${DEMO_BOB_PASSWORD}" == "bob" ]]; then
  echo "ERROR: refusing to render production realm with development default secrets" >&2
  exit 1
fi

OUTPUT_DIR="$(cd "$(dirname "${OUTPUT_FILE}")" && pwd)"
OUTPUT_BASE="$(basename "${OUTPUT_FILE}")"
TMP_FILE="${OUTPUT_DIR}/.${OUTPUT_BASE}.tmp.$$"

cleanup_tmp() {
  rm -f "${TMP_FILE}"
}
trap cleanup_tmp EXIT

umask 077
# Pass secrets through environment inheritance (`-e VAR`, never `-e VAR=val`) so secrets
# never appear in process argv. Mount template read-only and capture stdout on the host.
docker run --rm \
  -v "${TEMPLATE_FILE}:/template.json:ro" \
  -e APP_DOMAIN \
  -e OIDC_CLIENT_SECRET \
  -e DEMO_ALICE_PASSWORD \
  -e DEMO_BOB_PASSWORD \
  "${NODE_TOOL_IMAGE}" \
  node -e '
    const fs = require("node:fs");
    const raw = JSON.parse(fs.readFileSync("/template.json", "utf8"));
    const replacements = {
      "__APP_DOMAIN__": process.env.APP_DOMAIN,
      "__OIDC_CLIENT_SECRET__": process.env.OIDC_CLIENT_SECRET,
      "__DEMO_ALICE_PASSWORD__": process.env.DEMO_ALICE_PASSWORD,
      "__DEMO_BOB_PASSWORD__": process.env.DEMO_BOB_PASSWORD,
    };
    function walk(node) {
      if (typeof node === "string") {
        let out = node;
        for (const [k, v] of Object.entries(replacements)) {
          out = out.split(k).join(v);
        }
        return out;
      }
      if (Array.isArray(node)) return node.map(walk);
      if (node && typeof node === "object") {
        const next = {};
        for (const [k, v] of Object.entries(node)) next[k] = walk(v);
        return next;
      }
      return node;
    }
    process.stdout.write(JSON.stringify(walk(raw), null, 2) + "\n");
  ' > "${TMP_FILE}"

mv -f "${TMP_FILE}" "${OUTPUT_FILE}"
trap - EXIT

# Keycloak runs as uid 1000 (gid 0). When the host deploy user is already uid 1000, mode 600
# is directly readable by Keycloak. Otherwise set owner to uid 1000 and group to the host
# user's gid with mode 640 so Keycloak and the deploy user can read it while world has no access.
HOST_UID="$(id -u)"
HOST_GID="$(id -g)"
if [[ "${HOST_UID}" -eq 1000 ]]; then
  chmod 600 "${OUTPUT_FILE}"
  echo "Rendered ${OUTPUT_FILE} (uid 1000, mode 600) for https://${APP_DOMAIN}"
else
  docker run --rm --user 0:0 \
    -v "${OUTPUT_DIR}:/out" \
    "${NODE_TOOL_IMAGE}" \
    sh -c 'chown "1000:$1" "/out/$2" && chmod 640 "/out/$2"' _ "${HOST_GID}" "${OUTPUT_BASE}"
  echo "Rendered ${OUTPUT_FILE} (owner 1000:${HOST_GID}, mode 640) for https://${APP_DOMAIN}"
fi
