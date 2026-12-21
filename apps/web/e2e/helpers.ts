import AxeBuilder from '@axe-core/playwright';
import { expect, type BrowserContext, type Page } from '@playwright/test';
import { Redis } from 'ioredis';

const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://localhost:6379';

// Minimal 1x1 transparent PNG so e2e tests never depend on external CARTO tile servers
const ONE_PX_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

export async function stubCartoTiles(context: BrowserContext): Promise<void> {
  const fulfillEmptyTile = async (route: Parameters<Parameters<BrowserContext['route']>[1]>[0]) => {
    await route.fulfill({
      status: 200,
      contentType: 'image/png',
      body: ONE_PX_PNG,
    });
  };
  await context.route('**/*basemaps.cartocdn.com/**', fulfillEmptyTile);
  await context.route('**/*server.arcgisonline.com/**', fulfillEmptyTile);
  await context.route('**/*static-map-tiles-api.arcgis.com/**', fulfillEmptyTile);
}

/**
 * Logs in via the real Keycloak login form starting from our Vite origin (`http://localhost:5173`).
 */
export async function loginViaKeycloak(
  page: Page,
  username: string,
  password: string,
  startPath = '/',
): Promise<void> {
  await page.goto(startPath);
  const signInBtn = page.getByTestId('sign-in-button');
  await expect(signInBtn).toBeVisible();
  await signInBtn.click();

  await page.waitForURL(/localhost:8080\/realms\/tracker/, { timeout: 20_000 });
  await page.fill('#username', username);
  await page.fill('#password', password);
  await page.click('#kc-login');

  await page.waitForURL(/http:\/\/localhost:5173/, { timeout: 20_000 });
  await expect(page.getByTestId('status-island')).toBeVisible({ timeout: 35_000 });
  await expect(page.getByTestId('connection-status')).toContainText('Live', { timeout: 20_000 });
}

/**
 * Asserts zero serious or critical accessibility violations via @axe-core/playwright.
 */
export async function assertNoSeriousA11yViolations(page: Page, screenName: string): Promise<void> {
  const results = await new AxeBuilder({ page }).exclude('.leaflet-tile-pane').analyze();
  const blocking = results.violations.filter(
    (v) => v.impact === 'serious' || v.impact === 'critical',
  );
  expect(
    blocking,
    `Expected 0 serious/critical axe issues on ${screenName}, found:\n${JSON.stringify(
      blocking.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.length })),
      null,
      2,
    )}`,
  ).toEqual([]);
}

async function scanKeys(redis: Redis, match: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [nextCursor, batch] = await redis.scan(cursor, 'MATCH', match, 'COUNT', 200);
    cursor = nextCursor;
    keys.push(...batch);
  } while (cursor !== '0');
  return keys;
}

/**
 * Deletes every Redis `sess:*` key belonging to `displayName` so the gateway's 5 s
 * session-expiry sweep emits `auth:expired` to that user's live socket.
 */
export async function deleteRedisSessionsForUser(displayName: string): Promise<number> {
  const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 3 });
  try {
    const keys = await scanKeys(redis, 'sess:*');
    let deleted = 0;
    for (const key of keys) {
      const raw = await redis.get(key);
      if (raw && raw.includes(displayName)) {
        await redis.del(key);
        deleted += 1;
      }
    }
    return deleted;
  } finally {
    await redis.quit();
  }
}

/**
 * Clears live presence & offline tombstones in Redis before a test run so repeated
 * `--repeat-each=3` runs start cleanly without leftover tombstones blocking re-login.
 */
export async function clearRedisPresenceAndLimits(): Promise<void> {
  const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 3 });
  try {
    for (const pattern of ['presence:*', 'loc:last:*', 'rl:*']) {
      const keys = await scanKeys(redis, pattern);
      if (keys.length > 0) {
        await redis.del(...keys);
      }
    }
  } finally {
    await redis.quit();
  }
}
