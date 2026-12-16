#!/usr/bin/env bash
set -euo pipefail

# Renders `infra/keycloak/tracker-realm.prod.json` (mode 600, gitignored) from
# `infra/keycloak/tracker-realm.prod.template.json` using values from `.env.production`.
# Never commit the rendered file.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
ENV_FILE="${1:-${REPO_ROOT}/.env.production}"
TEMPLATE_FILE="${SCRIPT_DIR}/tracker-realm.prod.template.json"
OUTPUT_FILE="${2:-${SCRIPT_DIR}/tracker-realm.prod.json}"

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

umask 077
node -e '
  const fs = require("node:fs");
  const templatePath = process.argv[1];
  const outputPath = process.argv[2];
  const raw = JSON.parse(fs.readFileSync(templatePath, "utf8"));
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
  const rendered = walk(raw);
  fs.writeFileSync(outputPath, JSON.stringify(rendered, null, 2) + "\n", { mode: 0o600 });
' "${TEMPLATE_FILE}" "${OUTPUT_FILE}"

chmod 600 "${OUTPUT_FILE}"
echo "Rendered ${OUTPUT_FILE} (mode 600) for https://${APP_DOMAIN}"
