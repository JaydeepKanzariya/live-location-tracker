import { createServer, type Server } from 'node:http';
import type { Logger } from 'pino';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

export { Registry };

export function createMetricsRegistry(service: string): Registry {
  const registry = new Registry();
  registry.setDefaultLabels({ service });
  collectDefaultMetrics({ register: registry });
  return registry;
}

export interface GatewayMetrics {
  registry: Registry;
  socketConnections: Gauge;
  locationUpdatesTotal: Counter<'result'>;
  kafkaProduceDurationSeconds: Histogram;
  socketEmitBatchSize: Histogram;
  locationE2eLatencySeconds: Histogram;
  authCallbacksTotal: Counter<'result'>;
  eventsConsumedTotal: Counter<'group'>;
  eventsInvalidTotal: Counter<'reason'>;
  dlqRecordsTotal: Counter<'group'>;
}

export function createGatewayMetrics(service = 'gateway'): GatewayMetrics {
  const registry = createMetricsRegistry(service);
  return {
    registry,
    socketConnections: new Gauge({
      name: 'socket_connections',
      help: 'Current active authenticated Socket.IO connections on this gateway replica',
      registers: [registry],
    }),
    locationUpdatesTotal: new Counter({
      name: 'location_updates_total',
      help: 'Total location:update events handled by the gateway pipeline',
      labelNames: ['result'] as const,
      registers: [registry],
    }),
    kafkaProduceDurationSeconds: new Histogram({
      name: 'kafka_produce_duration_seconds',
      help: 'Duration of Kafka produce calls in seconds',
      buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      registers: [registry],
    }),
    socketEmitBatchSize: new Histogram({
      name: 'socket_emit_batch_size',
      help: 'Number of user entries emitted per location:batch flush',
      buckets: [1, 2, 5, 10, 25, 50, 100, 250, 500],
      registers: [registry],
    }),
    locationE2eLatencySeconds: new Histogram({
      name: 'location_e2e_latency_seconds',
      help: 'Observed latency from client occurredAt to gateway broadcaster emit in seconds',
      buckets: [0.025, 0.05, 0.1, 0.2, 0.35, 0.5, 1, 2, 5, 10],
      registers: [registry],
    }),
    authCallbacksTotal: new Counter({
      name: 'auth_callbacks_total',
      help: 'Total OIDC /auth/callback attempts by result',
      labelNames: ['result'] as const,
      registers: [registry],
    }),
    eventsConsumedTotal: new Counter({
      name: 'events_consumed_total',
      help: 'Total Kafka events consumed by consumer group',
      labelNames: ['group'] as const,
      registers: [registry],
    }),
    eventsInvalidTotal: new Counter({
      name: 'events_invalid_total',
      help: 'Total invalid Kafka records encountered by reason',
      labelNames: ['reason'] as const,
      registers: [registry],
    }),
    dlqRecordsTotal: new Counter({
      name: 'dlq_records_total',
      help: 'Total poison records published to the dead-letter queue',
      labelNames: ['group'] as const,
      registers: [registry],
    }),
  };
}

export interface HistoryWriterMetrics {
  registry: Registry;
  eventsConsumedTotal: Counter<'group'>;
  eventsInvalidTotal: Counter<'reason'>;
  dbBatchDurationSeconds: Histogram;
  dbRowsInsertedTotal: Counter;
  historyDownsampledTotal: Counter;
  dlqRecordsTotal: Counter<'group'>;
}

export function createHistoryWriterMetrics(service = 'history-writer'): HistoryWriterMetrics {
  const registry = createMetricsRegistry(service);
  return {
    registry,
    eventsConsumedTotal: new Counter({
      name: 'events_consumed_total',
      help: 'Total Kafka events consumed by consumer group',
      labelNames: ['group'] as const,
      registers: [registry],
    }),
    eventsInvalidTotal: new Counter({
      name: 'events_invalid_total',
      help: 'Total invalid Kafka records encountered by reason',
      labelNames: ['reason'] as const,
      registers: [registry],
    }),
    dbBatchDurationSeconds: new Histogram({
      name: 'db_batch_duration_seconds',
      help: 'Duration of TimescaleDB writeBatch transactions in seconds',
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers: [registry],
    }),
    dbRowsInsertedTotal: new Counter({
      name: 'db_rows_inserted_total',
      help: 'Total rows inserted into location_history',
      registers: [registry],
    }),
    historyDownsampledTotal: new Counter({
      name: 'history_downsampled_total',
      help: 'Total location updates skipped by downsampling',
      registers: [registry],
    }),
    dlqRecordsTotal: new Counter({
      name: 'dlq_records_total',
      help: 'Total poison records published to the dead-letter queue',
      labelNames: ['group'] as const,
      registers: [registry],
    }),
  };
}

export interface PresenceProjectorMetrics {
  registry: Registry;
  eventsConsumedTotal: Counter<'group'>;
  eventsInvalidTotal: Counter<'reason'>;
  dlqRecordsTotal: Counter<'group'>;
  staleUsersEmittedTotal: Counter;
}

export function createPresenceProjectorMetrics(
  service = 'presence-projector',
): PresenceProjectorMetrics {
  const registry = createMetricsRegistry(service);
  return {
    registry,
    eventsConsumedTotal: new Counter({
      name: 'events_consumed_total',
      help: 'Total Kafka events consumed by consumer group',
      labelNames: ['group'] as const,
      registers: [registry],
    }),
    eventsInvalidTotal: new Counter({
      name: 'events_invalid_total',
      help: 'Total invalid Kafka records encountered by reason',
      labelNames: ['reason'] as const,
      registers: [registry],
    }),
    dlqRecordsTotal: new Counter({
      name: 'dlq_records_total',
      help: 'Total poison records published to the dead-letter queue',
      labelNames: ['group'] as const,
      registers: [registry],
    }),
    staleUsersEmittedTotal: new Counter({
      name: 'presence_stale_emitted_total',
      help: 'Total presence.stale events emitted by the leader sweep',
      registers: [registry],
    }),
  };
}

export interface InternalObservabilityServerOptions {
  port: number;
  host?: string;
  registry: Registry;
  logger: Logger;
  isHealthy?: () => boolean | Promise<boolean>;
}

export interface InternalObservabilityServer {
  port: number;
  close(): Promise<void>;
}

/**
 * Lightweight internal HTTP server bound on a dedicated non-public port (`METRICS_PORT`) serving:
 * - `GET /metrics` for Prometheus scraping
 * - `GET /healthz` for distroless container healthchecks
 * Never proxied through Caddy.
 */
export async function startInternalObservabilityServer(
  options: InternalObservabilityServerOptions,
): Promise<InternalObservabilityServer> {
  const host = options.host ?? '0.0.0.0';
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && path === '/metrics') {
      void options.registry
        .metrics()
        .then((body) => {
          res.writeHead(200, { 'content-type': options.registry.contentType });
          res.end(body);
        })
        .catch((err: unknown) => {
          options.logger.error(
            { err: err instanceof Error ? err.message : String(err) },
            'failed to render prometheus metrics',
          );
          res.writeHead(500, { 'content-type': 'text/plain' });
          res.end('metrics_error');
        });
      return;
    }

    if (req.method === 'GET' && path === '/healthz') {
      void Promise.resolve(options.isHealthy ? options.isHealthy() : true)
        .then((ok) => {
          res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: ok ? 'ok' : 'unhealthy' }));
        })
        .catch(() => {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: 'unhealthy' }));
        });
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  // Read the bound TCP port strictly from the OS socket address (never falling back to
  // env-derived `options.port`) so static analysis does not flag clear-text logging of env vars.
  const boundPort = typeof addr === 'object' && addr ? addr.port : 0;
  options.logger.info({ port: boundPort }, 'internal observability server listening');

  return {
    port: boundPort,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
