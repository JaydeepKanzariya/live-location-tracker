import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  buildOtlpTracesUrl,
  createGatewayMetrics,
  createLogger,
  extractSpanLinks,
  getTracer,
  hashUserId,
  injectTraceHeaders,
  isOtelDisabled,
  startInternalObservabilityServer,
} from './index.js';
import { installInMemorySpanCapture } from './testing.js';

describe('@llt/observability', () => {
  it('redacts raw coordinates and auth headers from INFO logs', () => {
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString());
        callback();
      },
    });

    const logger = createLogger({ service: 'test-service', level: 'info', destination });
    logger.info(
      { lat: 23.0225, lng: 72.5714, userHash: hashUserId('alice-sub') },
      'location received',
    );

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(parsed['lat']).toBe('[REDACTED]');
    expect(parsed['lng']).toBe('[REDACTED]');
    expect(parsed['userHash']).toBe(hashUserId('alice-sub'));
    expect(lines[0]).not.toContain('23.0225');
    expect(lines[0]).not.toContain('72.5714');
  });

  it('redacts nested coordinates and secrets, including inside arrays of events', () => {
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString());
        callback();
      },
    });
    const logger = createLogger({ service: 'test-service', level: 'info', destination });
    logger.info(
      {
        event: { position: { lat: 11.111, lng: 22.222 } },
        batch: { events: [{ lat: 33.333, lng: 44.444 }] },
        session: { refreshToken: 'rt-secret-value' },
      },
      'nested',
    );
    for (const leaked of ['11.111', '22.222', '33.333', '44.444', 'rt-secret-value']) {
      expect(lines[0]).not.toContain(leaked);
    }
  });

  it('injects active OpenTelemetry trace_id and span_id into pino logs', async () => {
    const capture = installInMemorySpanCapture();
    try {
      const lines: string[] = [];
      const destination = new Writable({
        write(chunk, _encoding, callback) {
          lines.push(chunk.toString());
          callback();
        },
      });
      const logger = createLogger({ service: 'test-service', level: 'info', destination });
      const tracer = getTracer('test-logger');

      let expectedTraceId = '';
      let expectedSpanId = '';
      tracer.startActiveSpan('test.op', (span) => {
        expectedTraceId = span.spanContext().traceId;
        expectedSpanId = span.spanContext().spanId;
        logger.info({ msg: 'correlated' });
        span.end();
      });

      expect(lines).toHaveLength(1);
      const parsed = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
      expect(parsed['trace_id']).toBe(expectedTraceId);
      expect(parsed['span_id']).toBe(expectedSpanId);
    } finally {
      await capture.restore();
    }
  });

  it('produces a stable 12-char hex hash for userId', () => {
    const h1 = hashUserId('oidc-sub-alice');
    const h2 = hashUserId('oidc-sub-alice');
    const h3 = hashUserId('oidc-sub-bob');
    expect(h1).toHaveLength(12);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });

  it('preserves existing headers and extracts deduplicated span links across Kafka headers', async () => {
    const capture = installInMemorySpanCapture();
    try {
      const tracer = getTracer('test-links');
      let h1: Record<string, string> = {};
      let h2: Record<string, string> = {};

      tracer.startActiveSpan('p1', (span) => {
        h1 = injectTraceHeaders({ 'content-type': 'application/json' });
        span.end();
      });
      tracer.startActiveSpan('p2', (span) => {
        h2 = injectTraceHeaders({});
        span.end();
      });

      expect(h1['content-type']).toBe('application/json');
      expect(h1['traceparent']).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

      const links = extractSpanLinks([{ headers: h1 }, { headers: h1 }, { headers: h2 }]);
      expect(links).toHaveLength(2);
    } finally {
      await capture.restore();
    }
  });

  it('disables OTel SDK when OTEL_SDK_DISABLED=true, in tests, or without an endpoint', () => {
    expect(
      isOtelDisabled({
        OTEL_SDK_DISABLED: 'true',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel:4318',
      }),
    ).toBe(true);
    expect(
      isOtelDisabled({ NODE_ENV: 'test', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel:4318' }),
    ).toBe(true);
    expect(isOtelDisabled({ NODE_ENV: 'production', OTEL_EXPORTER_OTLP_ENDPOINT: '' })).toBe(true);
    expect(
      isOtelDisabled({ NODE_ENV: 'production', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel:4318' }),
    ).toBe(false);
    expect(buildOtlpTracesUrl('http://otel-collector:4318')).toBe(
      'http://otel-collector:4318/v1/traces',
    );
    expect(buildOtlpTracesUrl('http://otel-collector:4318/v1/traces')).toBe(
      'http://otel-collector:4318/v1/traces',
    );
    expect(buildOtlpTracesUrl(`http://otel-collector:4318${'/'.repeat(100_000)}`)).toBe(
      'http://otel-collector:4318/v1/traces',
    );
    expect(buildOtlpTracesUrl('http://otel-collector:4318/v1/traces///')).toBe(
      'http://otel-collector:4318/v1/traces',
    );
  });

  it('serves Prometheus /metrics and /healthz on an internal observability port', async () => {
    const metrics = createGatewayMetrics('gateway-test');
    metrics.socketConnections.set(42);
    metrics.locationUpdatesTotal.inc({ result: 'ok' });

    let healthy = true;
    const server = await startInternalObservabilityServer({
      port: 0,
      host: '127.0.0.1',
      registry: metrics.registry,
      logger: createLogger({ service: 'test', level: 'silent' }),
      isHealthy: () => healthy,
    });

    try {
      const metricsRes = await fetch(`http://127.0.0.1:${server.port}/metrics`);
      expect(metricsRes.status).toBe(200);
      const body = await metricsRes.text();
      expect(body).toContain('socket_connections{service="gateway-test"} 42');
      expect(body).toContain('location_updates_total{result="ok",service="gateway-test"} 1');
      expect(body).toContain('nodejs_eventloop_lag_seconds');

      const okHealth = await fetch(`http://127.0.0.1:${server.port}/healthz`);
      expect(okHealth.status).toBe(200);

      healthy = false;
      const badHealth = await fetch(`http://127.0.0.1:${server.port}/healthz`);
      expect(badHealth.status).toBe(503);
    } finally {
      await server.close();
    }
  });
});
