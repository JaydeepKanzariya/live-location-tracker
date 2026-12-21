import { loadConfig, PresenceProjectorEnvSchema } from '@llt/config';
import { KafkaEventBus } from '@llt/kafka';
import {
  createLogger,
  createPresenceProjectorMetrics,
  shutdownOtelSdk,
  startInternalObservabilityServer,
  type InternalObservabilityServer,
} from '@llt/observability';
import { Redis } from 'ioredis';
import {
  DEFAULT_OFFLINE_TOMBSTONE_TTL_SEC,
  PRESENCE_KEYS,
  RedisPresenceProjectionStore,
} from './presence-store.js';
import { PresenceProjector } from './projector.js';

const config = loadConfig(PresenceProjectorEnvSchema);
const logger = createLogger({ service: 'presence-projector', level: config.LOG_LEVEL });
const metrics = createPresenceProjectorMetrics('presence-projector');

process.on('unhandledRejection', (reason: unknown) => {
  logger.error(
    { err: reason instanceof Error ? reason.message : String(reason) },
    'unhandled promise rejection in presence-projector',
  );
});

const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3 });
redis.on('error', (err) => logger.error({ err: err.message }, 'redis error'));

const bus = new KafkaEventBus({
  brokers: config.KAFKA_BROKERS,
  clientId: `${config.KAFKA_CLIENT_ID}-presence-projector`,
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

const sweepLockKey =
  config.KAFKA_PRESENCE_GROUP === 'presence-projector'
    ? PRESENCE_KEYS.SWEEP_LOCK
    : `${PRESENCE_KEYS.SWEEP_LOCK}:${config.KAFKA_PRESENCE_GROUP}`;

const projector = new PresenceProjector({
  bus,
  store: new RedisPresenceProjectionStore(redis, DEFAULT_OFFLINE_TOMBSTONE_TTL_SEC, sweepLockKey),
  locationTopic: config.KAFKA_TOPIC,
  presenceTopic: config.KAFKA_PRESENCE_TOPIC,
  lastLocationTopic: config.KAFKA_LAST_LOCATION_TOPIC,
  groupId: config.KAFKA_PRESENCE_GROUP,
  dlqTopic: config.KAFKA_DLQ_TOPIC,
  staleAfterMs: config.LOCATION_STALE_AFTER_MS,
  sweepIntervalMs: config.LOCATION_STALE_SWEEP_MS,
  sweepLockTtlMs: config.PRESENCE_LEADER_LOCK_TTL_MS,
  userTtlSec: config.PRESENCE_USER_TTL_SEC,
  logger,
  metrics,
});

async function main(): Promise<void> {
  let stopping = false;
  let obsServer: InternalObservabilityServer | null = null;
  if (config.METRICS_PORT > 0) {
    obsServer = await startInternalObservabilityServer({
      port: config.METRICS_PORT,
      registry: metrics.registry,
      logger,
      isHealthy: () => !stopping,
    });
  }

  await bus.connect();
  await projector.start();

  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down presence-projector');
    let exitCode = 0;
    try {
      await projector.stop();
      await bus.disconnect();
      await redis.quit();
      await obsServer?.close();
      await shutdownOtelSdk();
    } catch (err) {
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
    'presence-projector failed to start',
  );
  process.exit(1);
});
