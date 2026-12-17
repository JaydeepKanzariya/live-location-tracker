#!/usr/bin/env node
/**
 * Read-only post-deploy smoke test (§5.8).
 *
 * Verifies:
 *   1. HTTPS + TLS validity on `https://${APP_DOMAIN}/readyz` (200, redisOk & kafkaOk true).
 *   2. Edge security boundaries: `/metrics` returns 404 on app host, `/admin` returns 403 on auth host.
 *   3. Security headers present (`HSTS`, `X-Content-Type-Options`, `Referrer-Policy`,
 *      `Permissions-Policy`, CSP, and no `Server` header).
 *   4. Optional real Playwright OIDC login/logout as `alice` when `SMOKE_RUN_PLAYWRIGHT=true`
 *      and `DEMO_ALICE_PASSWORD` is set. Strictly read-only: NEVER calls `DELETE /api/locations/history`.
 */

import assert from 'node:assert/strict';

const appDomain = process.env['APP_DOMAIN'];
const authDomain = process.env['AUTH_DOMAIN'];
if (!appDomain || !authDomain) {
  console.error('ERROR: APP_DOMAIN and AUTH_DOMAIN must be set in environment');
  process.exit(1);
}

const appBase = `https://${appDomain}`;
const authBase = `https://${authDomain}`;

async function fetchWithTimeout(url, init = {}, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function checkReadyAndHeaders() {
  const readyRes = await fetchWithTimeout(`${appBase}/readyz`);
  assert.equal(readyRes.status, 200, `/readyz returned ${readyRes.status}`);
  const body = await readyRes.json();
  assert.equal(body.status, 'ready', `/readyz status was ${body.status}`);
  assert.equal(body.redisOk, true, '/readyz redisOk was not true');
  assert.equal(body.kafkaOk, true, '/readyz kafkaOk was not true');

  const homeRes = await fetchWithTimeout(`${appBase}/`);
  assert.equal(homeRes.status, 200, `GET / returned ${homeRes.status}`);
  assert.ok(homeRes.headers.get('strict-transport-security'), 'missing HSTS header');
  assert.equal(homeRes.headers.get('x-content-type-options'), 'nosniff', 'missing nosniff header');
  assert.equal(
    homeRes.headers.get('referrer-policy'),
    'strict-origin-when-cross-origin',
    'unexpected Referrer-Policy',
  );
  assert.ok(
    homeRes.headers.get('permissions-policy')?.includes('geolocation=(self)'),
    'missing geolocation=(self) Permissions-Policy',
  );
  assert.ok(
    homeRes.headers.get('content-security-policy') ||
      homeRes.headers.get('content-security-policy-report-only'),
    'missing Content-Security-Policy header',
  );
  assert.equal(homeRes.headers.get('server'), null, 'Server header must be stripped');

  const metricsRes = await fetchWithTimeout(`${appBase}/metrics`);
  assert.equal(
    metricsRes.status,
    404,
    `/metrics must return 404 through Caddy, got ${metricsRes.status}`,
  );

  const adminRes = await fetchWithTimeout(`${authBase}/admin/`);
  assert.equal(
    adminRes.status,
    403,
    `Keycloak /admin must return 403 publicly, got ${adminRes.status}`,
  );

  const masterRealmRes = await fetchWithTimeout(
    `${authBase}/realms/master/protocol/openid-connect/auth`,
  );
  assert.equal(
    masterRealmRes.status,
    403,
    `Keycloak /realms/master must return 403 publicly, got ${masterRealmRes.status}`,
  );

  const oidcRes = await fetchWithTimeout(
    `${authBase}/realms/tracker/.well-known/openid-configuration`,
  );
  assert.equal(oidcRes.status, 200, `OIDC discovery returned ${oidcRes.status}`);
  console.log('HTTP/TLS/edge-security smoke checks passed.');
}

async function checkPlaywrightLogin() {
  const password = process.env['DEMO_ALICE_PASSWORD'];
  if (process.env['SMOKE_RUN_PLAYWRIGHT'] !== 'true' || !password) {
    console.log(
      'Skipping Playwright login check (set SMOKE_RUN_PLAYWRIGHT=true and DEMO_ALICE_PASSWORD to enable).',
    );
    return;
  }

  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  const cspViolations = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error' && msg.text().toLowerCase().includes('content security policy')) {
      cspViolations.push(msg.text());
    }
  });

  try {
    await page.goto(appBase, { waitUntil: 'networkidle' });
    await page.getByRole('link', { name: /sign in/i }).click();
    await page.waitForURL((u) => u.hostname === authDomain, { timeout: 15_000 });

    await page.fill('#username', 'alice');
    await page.fill('#password', password);
    await page.click('#kc-login');

    await page.waitForURL((u) => u.hostname === appDomain, { timeout: 20_000 });
    const cookies = await context.cookies(appBase);
    const sid = cookies.find((c) => c.name === '__Host-sid');
    assert.ok(sid, 'missing __Host-sid session cookie after production login');
    assert.equal(sid.httpOnly, true, '__Host-sid must be HttpOnly');
    assert.equal(sid.secure, true, '__Host-sid must be Secure');
    assert.equal(sid.sameSite, 'Lax', '__Host-sid must be SameSite=Lax');

    const meStatus = await page.evaluate(async () => {
      const r = await fetch('/auth/me', { credentials: 'include' });
      return r.status;
    });
    assert.equal(meStatus, 200, `/auth/me returned ${meStatus}`);
    assert.equal(cspViolations.length, 0, `CSP console violations: ${cspViolations.join('; ')}`);

    console.log('Playwright read-only login & __Host-sid cookie smoke check passed.');
  } finally {
    await browser.close();
  }
}

await checkReadyAndHeaders();
await checkPlaywrightLogin();
