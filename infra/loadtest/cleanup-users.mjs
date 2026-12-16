#!/usr/bin/env node
/**
 * Deletes all `loadtest-*` users created in Keycloak and wipes local `sessions.json` (§5.9).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const KC_ADMIN_URL = requiredEnv('KEYCLOAK_ADMIN_URL').replace(/\/+$/, '');
const KC_ADMIN_USER = requiredEnv('KEYCLOAK_ADMIN_USER');
const KC_ADMIN_PASS = requiredEnv('KEYCLOAK_ADMIN_PASS');
const REALM = process.env['KEYCLOAK_REALM'] ?? 'tracker';
const SESSIONS_PATH = path.join(__dirname, 'sessions.json');

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) {
    console.error(`ERROR: missing required environment variable ${name}`);
    process.exit(1);
  }
  return val;
}

async function getAdminToken() {
  const res = await fetch(`${KC_ADMIN_URL}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'admin-cli',
      username: KC_ADMIN_USER,
      password: KC_ADMIN_PASS,
    }),
  });
  if (!res.ok) throw new Error(`Admin token failed: ${res.status}`);
  return (await res.json()).access_token;
}

async function main() {
  let token = await getAdminToken();
  let tokenIssuedAt = Date.now();
  let deleted = 0;

  for (;;) {
    if (Date.now() - tokenIssuedAt > 45_000) {
      token = await getAdminToken();
      tokenIssuedAt = Date.now();
    }
    const listRes = await fetch(
      `${KC_ADMIN_URL}/admin/realms/${REALM}/users?search=loadtest-&max=100`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    if (!listRes.ok) throw new Error(`List users failed: ${listRes.status}`);
    const users = (await listRes.json()).filter((u) => u.username?.startsWith('loadtest-'));
    if (users.length === 0) break;

    for (const user of users) {
      const delRes = await fetch(`${KC_ADMIN_URL}/admin/realms/${REALM}/users/${user.id}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${token}` },
      });
      if (!delRes.ok && delRes.status !== 404) {
        throw new Error(`Delete user ${user.username} failed: ${delRes.status}`);
      }
      deleted += 1;
    }
    console.log(`  deleted ${deleted} loadtest users...`);
  }

  if (fs.existsSync(SESSIONS_PATH)) {
    fs.unlinkSync(SESSIONS_PATH);
    console.log(`Removed ${SESSIONS_PATH}`);
  }
  console.log(`Cleanup complete: deleted ${deleted} load-test users.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
