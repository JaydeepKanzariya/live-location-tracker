#!/usr/bin/env bash
set -euo pipefail

# Runs once on initial TimescaleDB/Postgres data directory creation to provision a dedicated
# database and role for production Keycloak (§5.3), isolated from the `tracker` app database.

: "${KEYCLOAK_DB_NAME:=keycloak}"
: "${KEYCLOAK_DB_USER:=keycloak}"
: "${KEYCLOAK_DB_PASSWORD:?KEYCLOAK_DB_PASSWORD must be set}"

psql -v ON_ERROR_STOP=1 \
  --username "${POSTGRES_USER}" \
  --dbname "${POSTGRES_DB}" \
  -v kc_user="${KEYCLOAK_DB_USER}" \
  -v kc_pass="${KEYCLOAK_DB_PASSWORD}" \
  -v kc_db="${KEYCLOAK_DB_NAME}" <<'EOSQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'kc_user', :'kc_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'kc_user')\gexec

SELECT format('CREATE DATABASE %I OWNER %I', :'kc_db', :'kc_user')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'kc_db')\gexec
EOSQL
