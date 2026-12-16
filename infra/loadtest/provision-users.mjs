#!/usr/bin/env node
/**
 * Provisions N real load-test users via the Keycloak Admin API and mints real `__Host-sid`
 * session cookies through the real OIDC Authorization Code + PKCE login flow (no auth bypass,
 * no test-only backdoor, §5.9).
 *
 * Writes gitignored `sessions.json` (mode 0600) read by Artillery scenarios.
 *
 * Required env vars:
 *   APP_BASE_URL           e.g. https://app.example.com
 *   KEYCLOAK_ADMIN_URL     e.g. http://127.0.0.1:18080 (via SSH tunnel to keycloak:8080)
 *   KEYCLOAK_ADMIN_USER    permanent Keycloak admin username
 *   KEYCLOAK_ADMIN_PASS    permanent Keycloak admin password
 *   LOADTEST_USER_COUNT    default 1000
 *   LOADTEST_USER_PASS     strong password satisfying Keycloak prod password policy
 *   LOADTEST_PACE_MS       delay between login flows (default 150 ms)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_BASE_URL = requiredEnv('APP_BASE_URL').replace(/\/+$/, '');
const KC_ADMIN_URL = requiredEnv('KEYCLOAK_ADMIN_URL').replace(/\/+$/, '');
const KC_ADMIN_USER = requiredEnv('KEYCLOAK_ADMIN_USER');
const KC_ADMIN_PASS = requiredEnv('KEYCLOAK_ADMIN_PASS');
const USER_COUNT = Number(process.env['LOADTEST_USER_COUNT'] ?? 1000);
const USER_PASS = requiredEnv('LOADTEST_USER_PASS');
const PACE_MS = Number(process.env['LOADTEST_PACE_MS'] ?? 150);
const REALM = process.env['KEYCLOAK_REALM'] ?? 'tracker';
const OUTPUT_PATH = path.join(__dirname, 'sessions.json');

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) {
    console.error(`ERROR: missing required environment variable ${name}`);
    process.exit(1);
  }
  return val;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CookieJar {
  constructor() {
    this.map = new Map();
  }
  ingest(res) {
    for (const raw of res.headers.getSetCookie()) {
      const [pair] = raw.split(';');
      if (!pair) continue;
      const eq = pair.indexOf('=');
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim();
      const val = pair.slice(eq + 1).trim();
      if (val === '') this.map.delete(name);
      else this.map.set(name, val);
    }
  }
  header() {
    return [...this.map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  get(name) {
    return this.map.get(name);
  }
}

async function getAdminToken() {
  const body = new URLSearchParams({
    grant_type: 'password',
    client_id: 'admin-cli',
    username: KC_ADMIN_USER,
    password: KC_ADMIN_PASS,
  });
  const res = await fetch(`${KC_ADMIN_URL}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) throw new Error(`Keycloak admin token failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return data.access_token;
}

async function ensureUser(adminToken, username) {
  const res = await fetch(`${KC_ADMIN_URL}/admin/realms/${REALM}/users`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${adminToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      username,
      enabled: true,
      email: `${username}@loadtest.invalid`,
      emailVerified: true,
      firstName: 'Load',
      lastName: username,
      credentials: [{ type: 'password', value: USER_PASS, temporary: false }],
    }),
  });
  if (res.status !== 201 && res.status !== 409) {
    throw new Error(`Create user ${username} failed: ${res.status} ${await res.text()}`);
  }
}

async function mintRealSessionCookie(username) {
  const appJar = new CookieJar();
  const kcJar = new CookieJar();

  // 1. Start OIDC Authorization Code + PKCE flow on the real gateway
  const startRes = await fetch(`${APP_BASE_URL}/auth/login`, { redirect: 'manual' });
  appJar.ingest(startRes);
  if (startRes.status !== 302) {
    throw new Error(`/auth/login for ${username} returned ${startRes.status}`);
  }
  const authUrl = startRes.headers.get('location');
  if (!authUrl) throw new Error('missing Location header from /auth/login');

  // 2. Load Keycloak login page and extract form action URL
  const loginPageRes = await fetch(authUrl, { redirect: 'manual' });
  kcJar.ingest(loginPageRes);
  const html = await loginPageRes.text();
  const actionMatch = /<form[^>]+id="kc-form-login"[^>]+action="([^"]+)"/i.exec(html);
  if (!actionMatch) {
    throw new Error(`could not find #kc-form-login form action for ${username}`);
  }
  const formAction = actionMatch[1].replaceAll('&amp;', '&');

  // 3. Submit credentials to Keycloak
  const postRes = await fetch(formAction, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: kcJar.header(),
    },
    body: new URLSearchParams({ username, password: USER_PASS }),
  });
  if (postRes.status !== 302) {
    throw new Error(`Keycloak credential post for ${username} returned ${postRes.status}`);
  }
  const callbackUrl = postRes.headers.get('location');
  if (!callbackUrl || !callbackUrl.includes('/auth/callback')) {
    throw new Error(`unexpected redirect after Keycloak login for ${username}: ${callbackUrl}`);
  }

  // 4. Complete /auth/callback on the gateway with the login state cookie
  const cbRes = await fetch(callbackUrl, {
    redirect: 'manual',
    headers: { cookie: appJar.header() },
  });
  appJar.ingest(cbRes);
  const sidName = appJar.get('__Host-sid') ? '__Host-sid' : 'sid';
  const sidVal = appJar.get(sidName);
  if (!sidVal) {
    throw new Error(
      `/auth/callback for ${username} did not issue session cookie (${cbRes.status})`,
    );
  }
  return `${sidName}=${sidVal}`;
}

async function main() {
  console.log(`Provisioning ${USER_COUNT} load-test users and minting real OIDC sessions...`);
  let adminToken = await getAdminToken();
  let tokenIssuedAt = Date.now();
  const sessions = [];

  for (let i = 1; i <= USER_COUNT; i += 1) {
    if (Date.now() - tokenIssuedAt > 45_000) {
      adminToken = await getAdminToken();
      tokenIssuedAt = Date.now();
    }
    const username = `loadtest-${String(i).padStart(4, '0')}`;
    await ensureUser(adminToken, username);
    const cookie = await mintRealSessionCookie(username);
    sessions.push({ username, cookie, isSharer: i % 10 === 1 });
    if (i % 50 === 0 || i === USER_COUNT) {
      console.log(`  minted ${i}/${USER_COUNT} sessions`);
    }
    if (PACE_MS > 0) await sleep(PACE_MS);
  }

  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(sessions, null, 2) + '\n', { mode: 0o600 });
  console.log(`Saved ${sessions.length} real sessions to ${OUTPUT_PATH} (mode 600).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
