import { GatewayEnvSchema, loadConfig } from '@llt/config';
import { KafkaEventBus } from '@llt/kafka';
import {
  createGatewayMetrics,
  createLogger,
  shutdownOtelSdk,
  startInternalObservabilityServer,
  type InternalObservabilityServer,
} from '@llt/observability';
import { Redis } from 'ioredis';
import pg from 'pg';
import { buildGateway } from './app.js';
import { OpenIdClientProvider } from './auth/oidc.js';
import {
  GATEWAY_AUTH_PG_POOL_DEFAULTS,
  GATEWAY_HISTORY_PG_POOL_DEFAULTS,
  PostgresGatewayDatabase,
} from './db/postgres.js';

const config = loadConfig(GatewayEnvSchema);

// ROLLBACK DEMO ONLY: deliberately bad build. CI runs with NODE_ENV=test|development so it passes;
// the production container exits here, never becomes healthy and triggers the automatic rollback.
// Revert this commit right after the demo.
if (config.NODE_ENV === 'production') {
  throw new Error('ROLLBACK DEMO: deliberately bad gateway build (revert this commit)');
}

const logger = createLogger({ service: `gateway:${config.INSTANCE_ID}`, level: config.LOG_LEVEL });
const metrics = createGatewayMetrics(`gateway:${config.INSTANCE_ID}`);

process.on('unhandledRejection', (reason: unknown) => {
  logger.error(
    { err: reason instanceof Error ? reason.message : String(reason) },
    'unhandled promise rejection in gateway',
  );
});

const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3 });
redis.on('error', (err) => logger.error({ err: err.message }, 'redis error'));

const authPgPool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  ...GATEWAY_AUTH_PG_POOL_DEFAULTS,
  max: config.GATEWAY_AUTH_PG_POOL_MAX,
});
authPgPool.on('error', (err) => logger.warn({ err: err.message }, 'auth postgres pool error'));

const historyPgPool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  ...GATEWAY_HISTORY_PG_POOL_DEFAULTS,
  max: config.GATEWAY_HISTORY_PG_POOL_MAX,
});
historyPgPool.on('error', (err) =>
  logger.warn({ err: err.message }, 'history postgres pool error'),
);
const db = new PostgresGatewayDatabase(authPgPool, historyPgPool);

const bus = new KafkaEventBus({
  brokers: config.KAFKA_BROKERS,
  clientId: `${config.KAFKA_CLIENT_ID}-${config.INSTANCE_ID}`,
  driver: config.KAFKA_DRIVER,
  ssl: config.KAFKA_SSL,
  ...(config.KAFKA_SASL_USERNAME
    ? {
        sasl: {
          mechanism: config.KAFKA_SASL_MECHANISM,
          username: config.KAFKA_SASL_USERNAME,
          password: config.KAFKA_SASL_PASSWORD,
        },
      }
    : {}),
});

const oidc = new OpenIdClientProvider({
  issuerUrl: config.OIDC_ISSUER_URL,
  clientId: config.OIDC_CLIENT_ID,
  clientSecret: config.OIDC_CLIENT_SECRET,
  scopes: config.OIDC_SCOPES,
  redirectUri: new URL('/auth/callback', config.APP_BASE_URL).href,
  postLogoutRedirectUri: config.APP_BASE_URL,
  allowInsecure: config.OIDC_ALLOW_INSECURE,
});

async function main(): Promise<void> {
  let obsServer: InternalObservabilityServer | null = null;
  if (config.METRICS_PORT > 0) {
    obsServer = await startInternalObservabilityServer({
      port: config.METRICS_PORT,
      registry: metrics.registry,
      logger,
    });
  }

  await bus.connect();
  const gateway = await buildGateway({ config, redis, bus, oidc, db, logger, metrics });
  const port = await gateway.start();
  logger.info({ port, instanceId: config.INSTANCE_ID }, 'gateway listening');

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    let exitCode = 0;
    try {
      await gateway.stop();
      await bus.disconnect();
      await redis.quit();
      await db.close();
      await obsServer?.close();
      await shutdownOtelSdk();
    } catch (err) {
      // A failed shutdown must not look like a clean one to the orchestrator.
      exitCode = 1;
      logger.error({ err: err instanceof Error ? err.message : String(err) }, 'shutdown failed');
    } finally {
      process.exit(exitCode);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err: unknown) => {
  logger.fatal(
    { err: err instanceof Error ? err.message : String(err) },
    'gateway failed to start',
  );
  process.exit(1);
});
