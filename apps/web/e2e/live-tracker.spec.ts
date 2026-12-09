import { expect, test } from '@playwright/test';
import {
  assertNoSeriousA11yViolations,
  clearRedisPresenceAndLimits,
  deleteRedisSessionsForUser,
  loginViaKeycloak,
  stubCartoTiles,
} from './helpers.js';

test.describe('Signal Live Location Tracker e2e', () => {
  test.beforeEach(async () => {
    await clearRedisPresenceAndLimits();
  });

  test('signed out gate makes zero /socket.io requests, shows login errors, and passes axe', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    await stubCartoTiles(context);
    const page = await context.newPage();

    const socketRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/socket.io')) {
        socketRequests.push(req.url());
      }
    });

    await page.goto('/');
    await expect(page.getByTestId('login-card')).toBeVisible();
    await expect(page.getByTestId('sign-in-button')).toHaveAttribute('href', /\/auth\/login/);

    // Verify no /socket.io request was ever attempted while signed out
    expect(socketRequests).toEqual([]);
    await assertNoSeriousA11yViolations(page, 'signed-out login gate');

    // Verify real messages for both ?error=login_failed and ?error=login_expired
    await page.goto('/?error=login_failed');
    await expect(page.getByTestId('login-error-banner')).toContainText(/could not be completed/i);

    await page.goto('/?error=login_expired');
    await expect(page.getByTestId('login-error-banner')).toContainText(/expired/i);
    expect(socketRequests).toEqual([]);

    // Open /auth/login on a fresh page so PreviewMap tiles cannot pollute the Keycloak
    // network check; verify zero external requests, signal theme CSS, form ids, and axe.
    const kcPage = await context.newPage();
    const keycloakExternalRequests: string[] = [];
    kcPage.on('request', (req) => {
      const u = req.url();
      if (
        !u.startsWith('http://localhost:5173/') &&
        !u.startsWith('http://localhost:8080/') &&
        !u.startsWith('data:')
      ) {
        keycloakExternalRequests.push(u);
      }
    });
    await kcPage.goto('/auth/login');
    await kcPage.waitForURL(/localhost:8080\/realms\/tracker/, { timeout: 20_000 });
    await expect(kcPage.locator('#username')).toBeVisible();
    await expect(kcPage.locator('#password')).toBeVisible();
    await expect(kcPage.locator('#kc-login')).toBeVisible();
    await expect(kcPage.locator('link[href*="/login/signal/css/signal.css"]')).toHaveCount(1);
    expect(keycloakExternalRequests).toEqual([]);
    await assertNoSeriousA11yViolations(kcPage, 'themed Keycloak login page');

    await context.close();
  });

  test('[F3][F8] two users live via Keycloak + Kafka: own echo confirms, bob sees alice move and leave on form logout, zero token leaks, passes axe', async ({
    browser,
  }) => {
    const aliceCtx = await browser.newContext({
      permissions: ['geolocation'],
      geolocation: { latitude: 23.0225, longitude: 72.5714, accuracy: 8 },
    });
    const bobCtx = await browser.newContext({
      permissions: ['geolocation'],
      geolocation: { latitude: 23.024, longitude: 72.573, accuracy: 10 },
    });
    await stubCartoTiles(aliceCtx);
    await stubCartoTiles(bobCtx);

    const alicePage = await aliceCtx.newPage();
    const bobPage = await bobCtx.newPage();

    // Monitor all readable response bodies on Alice's page for token leaks
    const leakedTokenResponses: string[] = [];
    alicePage.on('response', async (res) => {
      const url = res.url();
      if (!url.startsWith('http://localhost:5173/')) return;
      const ct = res.headers()['content-type'] ?? '';
      if (!ct.includes('json') && !ct.includes('text/plain')) return;
      try {
        const body = await res.text();
        if (body.includes('id_token') || body.includes('access_token')) {
          leakedTokenResponses.push(url);
        }
      } catch {
        // redirected or empty response body
      }
    });

    await loginViaKeycloak(alicePage, 'alice', 'alice');
    await loginViaKeycloak(bobPage, 'bob', 'bob');

    // Token safety checks on Alice's browser storage & cookies
    const tokenAudit = await alicePage.evaluate(() => {
      const cookie = document.cookie;
      const localEntries = Object.entries(window.localStorage);
      const sessionEntries = Object.entries(window.sessionStorage);
      const hasTokenIn = (entries: [string, string][]) =>
        entries.some(
          ([k, v]) =>
            /token|jwt|sid/i.test(k) ||
            /id_token|access_token|refresh_token/i.test(v) ||
            /^eyJ[A-Za-z0-9_-]+\./.test(v),
        );
      return {
        hasSessionCookie: /(?:^|;\s*)(?:__Host-)?sid=/.test(cookie),
        hasLocalStorageToken: hasTokenIn(localEntries),
        hasSessionStorageToken: hasTokenIn(sessionEntries),
      };
    });
    expect(tokenAudit.hasSessionCookie).toBe(false);
    expect(tokenAudit.hasLocalStorageToken).toBe(false);
    expect(tokenAudit.hasSessionStorageToken).toBe(false);
    expect(leakedTokenResponses).toEqual([]);

    // Accessibility check on live map screen
    await assertNoSeriousA11yViolations(alicePage, 'authenticated live map');

    // Alice enables live sharing
    await alicePage.getByTestId('share-toggle').click();

    // Alice's own status pill must reach Confirmed (her echo came back through Kafka)
    await expect(alicePage.getByTestId('echo-status-pill')).toContainText('Confirmed', {
      timeout: 15_000,
    });

    // Bob sees Alice's marker at the initial position (23.0225, 72.5714)
    const aliceOnBobMap = bobPage.locator('[data-peer-name="Alice Rider"]');
    await expect(aliceOnBobMap).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(
        async () => {
          const lat = Number(await aliceOnBobMap.getAttribute('data-lat'));
          const lng = Number(await aliceOnBobMap.getAttribute('data-lng'));
          return { lat: Number(lat.toFixed(4)), lng: Number(lng.toFixed(4)) };
        },
        { timeout: 15_000 },
      )
      .toEqual({ lat: 23.0225, lng: 72.5714 });

    // Move Alice ~60 m north-east (well under 300 m/s plausibility limit)
    await aliceCtx.setGeolocation({ latitude: 23.023, longitude: 72.5719, accuracy: 8 });

    // Bob's map updates to Alice's new coordinates
    await expect
      .poll(
        async () => {
          const lat = Number(await aliceOnBobMap.getAttribute('data-lat'));
          const lng = Number(await aliceOnBobMap.getAttribute('data-lng'));
          return { lat: Number(lat.toFixed(4)), lng: Number(lng.toFixed(4)) };
        },
        { timeout: 15_000 },
      )
      .toEqual({ lat: 23.023, lng: 72.5719 });

    // Alice logs out with the plain HTML form (<form method="POST" action="/auth/logout">)
    const logoutStart = Date.now();
    await alicePage.getByTestId('user-menu-button').click();
    await expect(alicePage.getByTestId('logout-button')).toBeVisible();
    await alicePage.getByTestId('logout-button').click();

    // Alice returns to the signed-out login gate after Keycloak RP-initiated logout
    await expect(alicePage.getByTestId('login-card')).toBeVisible({ timeout: 20_000 });

    // Alice's marker leaves Bob's map via user:offline (~5 s grace + Kafka).
    // Assert timeout < 22 s so the test MUST fail if removal only came from the 35 s client backstop.
    await expect(aliceOnBobMap).toHaveCount(0, { timeout: 22_000 });
    const elapsedMs = Date.now() - logoutStart;
    expect(elapsedMs).toBeLessThan(25_000);

    // Assert the persistent Event Log entry that ONLY `user:offline` creates (never the 35 s backstop)
    const stackTrigger = bobPage.getByTestId('avatar-stack-trigger');
    if (await stackTrigger.isVisible()) {
      await stackTrigger.click();
    }
    await expect(bobPage.getByTestId('presence-card')).toBeVisible();
    await bobPage.getByTestId('event-log-toggle').click();
    await expect(bobPage.getByTestId('event-log-list')).toContainText('Alice Rider went offline');

    await aliceCtx.close();
    await bobCtx.close();
  });

  test('[F3] permission denied (pre-denied) shows recovery card while keeping peers visible read-only and passes axe', async ({
    browser,
  }) => {
    // Bob shares his live position first
    const bobCtx = await browser.newContext({
      permissions: ['geolocation'],
      geolocation: { latitude: 23.0225, longitude: 72.5714, accuracy: 8 },
    });
    await stubCartoTiles(bobCtx);
    const bobPage = await bobCtx.newPage();
    await loginViaKeycloak(bobPage, 'bob', 'bob');
    await bobPage.getByTestId('share-toggle').click();
    await expect(bobPage.getByTestId('echo-status-pill')).toContainText('Confirmed', {
      timeout: 15_000,
    });

    // Alice logs in with geolocation already denied
    const aliceCtx = await browser.newContext();
    await stubCartoTiles(aliceCtx);
    await aliceCtx.addInitScript(() => {
      Object.defineProperty(navigator, 'permissions', {
        configurable: true,
        value: {
          query: async () => ({
            state: 'denied',
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
          }),
        },
      });
    });
    const alicePage = await aliceCtx.newPage();
    await loginViaKeycloak(alicePage, 'alice', 'alice');

    await expect(alicePage.getByTestId('permission-denied-card')).toBeVisible({ timeout: 10_000 });
    await expect(alicePage.locator('[data-peer-name="Bob Customer"]')).toBeVisible({
      timeout: 15_000,
    });

    await assertNoSeriousA11yViolations(alicePage, 'permission denied screen');

    await aliceCtx.close();
    await bobCtx.close();
  });

  test('[F3] real geolocation denial flow: explainer card -> confirm -> native browser denial -> recovery card with peers visible', async ({
    browser,
  }) => {
    // Bob shares live position so we also verify read-only peer visibility after real denial
    const bobCtx = await browser.newContext({
      permissions: ['geolocation'],
      geolocation: { latitude: 23.0225, longitude: 72.5714, accuracy: 8 },
    });
    await stubCartoTiles(bobCtx);
    const bobPage = await bobCtx.newPage();
    await loginViaKeycloak(bobPage, 'bob', 'bob');
    await bobPage.getByTestId('share-toggle').click();
    await expect(bobPage.getByTestId('echo-status-pill')).toContainText('Confirmed', {
      timeout: 15_000,
    });

    // Clean context with NO geolocation permission granted and NO navigator mocks
    const aliceCtx = await browser.newContext();
    await stubCartoTiles(aliceCtx);
    const alicePage = await aliceCtx.newPage();
    await loginViaKeycloak(alicePage, 'alice', 'alice');

    // Clicking Share when permission is 'prompt' displays the explainer card first
    await alicePage.getByTestId('share-toggle').click();
    await expect(alicePage.getByTestId('permission-prompt-card')).toBeVisible({ timeout: 10_000 });

    // Confirming triggers real navigator.geolocation.watchPosition, which headless Chromium denies
    await alicePage.getByTestId('confirm-location-permission').click();
    await expect(alicePage.getByTestId('permission-denied-card')).toBeVisible({ timeout: 15_000 });

    // Peers remain visible read-only on Alice's map
    await expect(alicePage.locator('[data-peer-name="Bob Customer"]')).toBeVisible({
      timeout: 15_000,
    });

    await aliceCtx.close();
    await bobCtx.close();
  });

  test('session expiry shows modal and re-login returns to the exact same view', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    await stubCartoTiles(context);
    const page = await context.newPage();

    const targetPath = '/?view=expiry-return';
    await loginViaKeycloak(page, 'alice', 'alice', targetPath);
    expect(page.url()).toContain('view=expiry-return');

    // Delete Alice's Redis session; gateway's 5 s sweep emits `auth:expired`
    const deleted = await deleteRedisSessionsForUser('Alice Rider');
    expect(deleted).toBeGreaterThanOrEqual(1);

    await expect(page.getByTestId('session-expired-modal')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('session-expired-signin').click();

    // Keycloak SSO may redirect immediately or present login form; handle both deterministically
    await expect
      .poll(
        async () => {
          const u = page.url();
          if (u.includes('localhost:8080/realms/tracker')) {
            const userInput = page.locator('#username');
            if (await userInput.isVisible()) {
              await page.fill('#username', 'alice');
              await page.fill('#password', 'alice');
              await page.click('#kc-login');
            }
          }
          return page.url();
        },
        { timeout: 20_000 },
      )
      .toContain('http://localhost:5173/?view=expiry-return');

    await expect(page.getByTestId('status-island')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('connection-status')).toContainText('Live', { timeout: 15_000 });

    await context.close();
  });

  test('prefers-reduced-motion disables radar pulse and snaps Leaflet marker position immediately without glide', async ({
    browser,
  }) => {
    const context = await browser.newContext({
      reducedMotion: 'reduce',
      permissions: ['geolocation'],
      geolocation: { latitude: 23.0225, longitude: 72.5714, accuracy: 8 },
    });
    await stubCartoTiles(context);
    const page = await context.newPage();

    await loginViaKeycloak(page, 'alice', 'alice');
    await page.getByTestId('share-toggle').click();

    const selfMarkerRoot = page.locator('[data-marker-user="self"]');
    const selfMarkerIcon = page.locator('.leaflet-marker-icon', { has: selfMarkerRoot });
    await expect(selfMarkerIcon).toBeVisible({ timeout: 10_000 });

    // Radar ring must not pulse / render under prefers-reduced-motion
    const radarDisplay = await page
      .locator('.signal-radar-ring')
      .first()
      .evaluate((el) => getComputedStyle(el).display);
    expect(radarDisplay).toBe('none');

    // Helper reads Leaflet's actual rendered map-pane translate3d(x, y, 0) on .leaflet-marker-icon
    // (independent of camera panning and independent of data-lat).
    const readLeafletPixelPos = () =>
      selfMarkerIcon.evaluate((el) => {
        const m = new DOMMatrix(getComputedStyle(el).transform);
        return { x: m.m41, y: m.m42 };
      });

    const beforePos = await readLeafletPixelPos();

    // Move Alice ~180 m north-east so Leaflet layer pixel shifts clearly (> 15 px at zoom 14)
    await context.setGeolocation({ latitude: 23.024, longitude: 72.573, accuracy: 8 });

    // Wait until Leaflet's actual rendered pixel position changes, then immediately sample it
    // and verify that 3 animation frames later it is STILL at that exact same pixel (no glide!).
    let immediatePos = beforePos;
    await expect
      .poll(
        async () => {
          immediatePos = await readLeafletPixelPos();
          return Math.hypot(immediatePos.x - beforePos.x, immediatePos.y - beforePos.y);
        },
        { timeout: 10_000 },
      )
      .toBeGreaterThan(10);

    // Wait 3 rAF ticks (no fixed sleep): if a 1500 ms glide were running, the marker would still be
    // moving across frames; with reduced motion it snapped in a single frame so delta === 0.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
        ),
    );
    const afterFramesPos = await readLeafletPixelPos();
    const driftAfterSnap = Math.hypot(
      afterFramesPos.x - immediatePos.x,
      afterFramesPos.y - immediatePos.y,
    );
    expect(driftAfterSnap).toBeLessThan(0.5);

    await context.close();
  });

  test('[F3][#20] zero workers or /socket.io while signed out; visibilitychange return delivers catch-up update via Kafka and terminates worker on stop', async ({
    browser,
  }) => {
    const aliceCtx = await browser.newContext({
      permissions: ['geolocation'],
      geolocation: { latitude: 23.0225, longitude: 72.5714, accuracy: 8 },
    });
    const bobCtx = await browser.newContext({
      permissions: ['geolocation'],
      geolocation: { latitude: 23.024, longitude: 72.573, accuracy: 10 },
    });
    await stubCartoTiles(aliceCtx);
    await stubCartoTiles(bobCtx);

    // Spy on Worker creation and termination without interfering with real Worker behaviour
    await aliceCtx.addInitScript(() => {
      const stats = { created: 0, terminated: 0 };
      (window as unknown as { __lltWorkerStats: typeof stats }).__lltWorkerStats = stats;
      const NativeWorker = window.Worker;
      class TrackedWorker extends NativeWorker {
        constructor(scriptURL: string | URL, options?: WorkerOptions) {
          super(scriptURL, options);
          stats.created += 1;
        }
        override terminate(): void {
          stats.terminated += 1;
          super.terminate();
        }
      }
      window.Worker = TrackedWorker;
    });

    const alicePage = await aliceCtx.newPage();
    const bobPage = await bobCtx.newPage();

    const signedOutSocketRequests: string[] = [];
    alicePage.on('request', (req) => {
      if (req.url().includes('/socket.io')) {
        signedOutSocketRequests.push(req.url());
      }
    });

    // While signed out: zero /socket.io requests and zero Web Workers created
    await alicePage.goto('/');
    await expect(alicePage.getByTestId('login-card')).toBeVisible();
    expect(signedOutSocketRequests).toEqual([]);
    const signedOutWorkers = await alicePage.evaluate(
      () =>
        (window as unknown as { __lltWorkerStats?: { created: number; terminated: number } })
          .__lltWorkerStats?.created ?? 0,
    );
    expect(signedOutWorkers).toBe(0);

    // Sign in both users
    await loginViaKeycloak(alicePage, 'alice', 'alice');
    await loginViaKeycloak(bobPage, 'bob', 'bob');

    // Start sharing as Alice -> heartbeat Web Worker starts and Bob sees Alice Live
    await alicePage.getByTestId('share-toggle').click();
    await expect(alicePage.getByTestId('echo-status-pill')).toContainText('Confirmed', {
      timeout: 15_000,
    });
    const aliceOnBobMap = bobPage.locator('[data-peer-name="Alice Rider"]');
    await expect(aliceOnBobMap).toBeVisible({ timeout: 15_000 });
    await expect(aliceOnBobMap).toHaveAttribute('data-stale', 'false');

    const activeWorkerStats = await alicePage.evaluate(
      () =>
        (window as unknown as { __lltWorkerStats: { created: number; terminated: number } })
          .__lltWorkerStats,
    );
    expect(activeWorkerStats.created).toBeGreaterThanOrEqual(1);

    // Simulate tab going hidden, moving slightly, then returning to visible
    await alicePage.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await aliceCtx.setGeolocation({ latitude: 23.0232, longitude: 72.5721, accuracy: 8 });

    await alicePage.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    // Catch-up update reaches Bob through Kafka and Alice stays Live
    await expect
      .poll(
        async () => {
          const lat = Number(await aliceOnBobMap.getAttribute('data-lat'));
          const lng = Number(await aliceOnBobMap.getAttribute('data-lng'));
          const stale = await aliceOnBobMap.getAttribute('data-stale');
          return { lat: Number(lat.toFixed(4)), lng: Number(lng.toFixed(4)), stale };
        },
        { timeout: 15_000 },
      )
      .toEqual({ lat: 23.0232, lng: 72.5721, stale: 'false' });

    // Stopping sharing terminates the heartbeat Web Worker
    await alicePage.getByTestId('share-toggle').click();
    const afterStopStats = await alicePage.evaluate(
      () =>
        (window as unknown as { __lltWorkerStats: { created: number; terminated: number } })
          .__lltWorkerStats,
    );
    expect(afterStopStats.terminated).toBeGreaterThanOrEqual(1);

    await aliceCtx.close();
    await bobCtx.close();
  });

  test('[F10][C-playback] seeds history trail, opens playback bar above ActionDock without overlap, plays, advances slider and playhead, passes axe', async ({
    browser,
  }) => {
    const aliceCtx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ['geolocation'],
      geolocation: { latitude: 23.0225, longitude: 72.5714, accuracy: 8 },
    });
    await stubCartoTiles(aliceCtx);
    const alicePage = await aliceCtx.newPage();

    await loginViaKeycloak(alicePage, 'alice', 'alice');
    await alicePage.getByTestId('share-toggle').click();
    await expect(alicePage.getByTestId('echo-status-pill')).toContainText('Confirmed', {
      timeout: 15_000,
    });

    // Walk 3 distinct steps (> 30 m apart, > 3 s apart) so history-writer persists >= 3 points
    const steps = [
      { latitude: 23.0229, longitude: 72.5718, accuracy: 8 },
      { latitude: 23.0234, longitude: 72.5724, accuracy: 8 },
      { latitude: 23.0239, longitude: 72.5731, accuracy: 8 },
    ];
    for (const pt of steps) {
      await alicePage.waitForTimeout(3_300);
      await aliceCtx.setGeolocation(pt);
    }

    // Wait until GET /api/locations/history returns >= 2 persisted points from TimescaleDB
    await expect
      .poll(
        async () => {
          const count = await alicePage.evaluate(async () => {
            const res = await fetch('/api/locations/history?window=30m', {
              credentials: 'same-origin',
            });
            if (!res.ok) return 0;
            const body = (await res.json()) as { properties?: { count?: number } };
            return body.properties?.count ?? 0;
          });
          return count;
        },
        { timeout: 20_000 },
      )
      .toBeGreaterThanOrEqual(2);

    // Open history -> playback bar appears paused above ActionDock
    await alicePage.getByTestId('dock-history').click();
    const bar = alicePage.getByTestId('history-playback-bar');
    await expect(bar).toBeVisible({ timeout: 15_000 });
    await expect(alicePage.locator('[data-testid="playback-head-marker"]')).toBeVisible();

    // Verify zero overlap with ActionDock and Leaflet attribution on desktop
    const layoutCheck = await alicePage.evaluate(() => {
      const barRect = document
        .querySelector('[data-testid="history-playback-bar"]')
        ?.getBoundingClientRect();
      const dockRect = document
        .querySelector('[data-testid="action-dock"]')
        ?.getBoundingClientRect();
      const attrRect = document
        .querySelector('.leaflet-control-attribution')
        ?.getBoundingClientRect();
      const overlaps = (a?: DOMRect, b?: DOMRect) =>
        Boolean(
          a && b && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top,
        );
      return {
        aboveDock: Boolean(barRect && dockRect && barRect.bottom <= dockRect.top + 1),
        overlapsDock: overlaps(barRect, dockRect),
        overlapsAttr: overlaps(barRect, attrRect),
      };
    });
    expect(layoutCheck).toEqual({ aboveDock: true, overlapsDock: false, overlapsAttr: false });

    await assertNoSeriousA11yViolations(alicePage, 'history playback view');

    // Start playback at 4x and verify slider value and playhead advance
    const slider = alicePage.getByTestId('playback-slider');
    const initialVal = Number(await slider.getAttribute('aria-valuenow'));
    await alicePage.getByTestId('playback-speed').click();
    await alicePage.getByTestId('playback-play-toggle').click();

    await expect
      .poll(async () => Number(await slider.getAttribute('aria-valuenow')), { timeout: 10_000 })
      .toBeGreaterThan(initialVal);

    // Turning history off stops and cleans up playback bar and playhead
    await alicePage.getByTestId('dock-history').click();
    await expect(bar).toHaveCount(0);
    await expect(alicePage.locator('[data-testid="playback-head-marker"]')).toHaveCount(0);

    await aliceCtx.close();
  });
});
