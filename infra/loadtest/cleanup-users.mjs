#!/usr/bin/env node
/**
 * Cleans up load-test data across app + Keycloak (§5.9, S11):
 *   1. If `APP_BASE_URL` and `sessions.json` are present, calls `DELETE /api/locations/history`
 *      (erasing TimescaleDB `location_history` rows, clearing Redis live presence & plausibility,
 *      and tombstoning `user-last-location`) followed by `POST /auth/logout` (deleting Redis
 *      `sess:*` sessions) for every provisioned load-test user.
 *   2. Deletes all `loadtest-*` users in Keycloak (Artillery + dedicated probe users).
 *   3. Removes local `sessions.json`, `sessions.csv`, and `probe-sessions.json`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_BASE_URL = (process.env['APP_BASE_URL'] ?? '').replace(/\/+$/, '');
const KC_ADMIN_URL = requiredEnv('KEYCLOAK_ADMIN_URL').replace(/\/+$/, '');
const KC_ADMIN_USER = requiredEnv('KEYCLOAK_ADMIN_USER');
const KC_ADMIN_PASS = requiredEnv('KEYCLOAK_ADMIN_PASS');
const REALM = process.env['KEYCLOAK_REALM'] ?? 'tracker';

const SESSIONS_PATH = path.join(__dirname, 'sessions.json');
const CSV_PATH = path.join(__dirname, 'sessions.csv');
const PROBE_PATH = path.join(__dirname, 'probe-sessions.json');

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

async function eraseAppDataAndSessions() {
  if (!APP_BASE_URL || !fs.existsSync(SESSIONS_PATH)) {
    console.log(
      'Skipping per-user app erasure/logout (set APP_BASE_URL with sessions.json present to erase history, presence & Redis sessions).',
    );
    return;
  }

  const sessions = JSON.parse(fs.readFileSync(SESSIONS_PATH, 'utf8'));
  let erased = 0;
  let loggedOut = 0;
  const CONCURRENCY = 10;

  for (let i = 0; i < sessions.length; i += CONCURRENCY) {
    const chunk = sessions.slice(i, i + CONCURRENCY);
    await Promise.all(
      chunk.map(async (session) => {
        const headers = {
          origin: APP_BASE_URL,
          cookie: session.cookie,
        };
        try {
          const delRes = await fetch(`${APP_BASE_URL}/api/locations/history`, {
            method: 'DELETE',
            headers,
          });
          if (delRes.ok) erased += 1;
        } catch {
          // Best-effort; continue cleaning remaining users.
        }
        try {
          const outRes = await fetch(`${APP_BASE_URL}/auth/logout`, {
            method: 'POST',
            redirect: 'manual',
            headers,
          });
          if (outRes.status >= 200 && outRes.status < 400) loggedOut += 1;
        } catch {
          // Best-effort; expired sessions auto-TTL in Redis.
        }
      }),
    );
  }

  console.log(
    `App cleanup: erased history/presence for ${erased}/${sessions.length} users and logged out ${loggedOut}/${sessions.length} Redis sessions.`,
  );
}

async function main() {
  await eraseAppDataAndSessions();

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
    console.log(`  deleted ${deleted} loadtest users from Keycloak...`);
  }

  for (const file of [SESSIONS_PATH, CSV_PATH, PROBE_PATH]) {
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      console.log(`Removed ${file}`);
    }
  }

  console.log(`Cleanup complete: deleted ${deleted} Keycloak load-test users.`);
  console.log(
    'Remaining artifacts: Redis offline tombstones auto-expire in 120s (rate-limit buckets in 60s). ' +
      "To remove empty synthetic `users` rows from Postgres on the VM, run: DELETE FROM users WHERE email LIKE '%@loadtest.invalid';",
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
