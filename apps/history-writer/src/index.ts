import { HistoryWriterEnvSchema, loadConfig } from '@llt/config';
import { KafkaEventBus } from '@llt/kafka';
import {
  createHistoryWriterMetrics,
  createLogger,
  shutdownOtelSdk,
  startInternalObservabilityServer,
  type InternalObservabilityServer,
} from '@llt/observability';
import pg from 'pg';
import { buildHistoryWriterPoolConfig } from './db/pool.js';
import { PostgresHistoryRepository } from './repository.js';
import { HistoryWriter } from './writer.js';

/**
 * Standalone DB history-writer process (consumer group `location-db-writer`).
 *
 * WHY a separate process & shared consumer group:
 * Database stalls or slow bulk writes must NEVER slow down the live map fan-out.
 * Partitions split across history-writer replicas as a work queue, and Kafka offsets
 * commit strictly AFTER the Postgres transaction commits.
 *
 * Schema migrations are run separately via `npm run v1:db:migrate` (never on app boot).
 */
const config = loadConfig(HistoryWriterEnvSchema);
const logger = createLogger({ service: 'history-writer', level: config.LOG_LEVEL });
const metrics = createHistoryWriterMetrics('history-writer');

process.on('unhandledRejection', (reason: unknown) => {
  logger.error(
    { err: reason instanceof Error ? reason.message : String(reason) },
    'unhandled promise rejection in history-writer',
  );
});

const pool = new pg.Pool(buildHistoryWriterPoolConfig(config));
pool.on('error', (err) => logger.error({ err: err.message }, 'postgres pool error'));

const bus = new KafkaEventBus({
  brokers: config.KAFKA_BROKERS,
  clientId: `${config.KAFKA_CLIENT_ID}-history-writer`,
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

const writer = new HistoryWriter({
  bus,
  repo: new PostgresHistoryRepository(pool),
  topic: config.KAFKA_TOPIC,
  groupId: config.KAFKA_DB_WRITER_GROUP,
  dlqTopic: config.KAFKA_DLQ_TOPIC,
  batchMaxSize: config.DB_BATCH_MAX_SIZE,
  downsample: {
    minDistanceM: config.HISTORY_MIN_DISTANCE_M,
    minIntervalMs: config.HISTORY_MIN_INTERVAL_MS,
  },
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
  await writer.start();

  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down history-writer');
    let exitCode = 0;
    try {
      await writer.stop();
      await bus.disconnect();
      await pool.end();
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
    'history-writer failed to start',
  );
  process.exit(1);
});
