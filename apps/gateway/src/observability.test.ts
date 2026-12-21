import { TOPIC_NAMES } from '@llt/contracts';
import { InMemoryEventBus } from '@llt/kafka';
import { createGatewayMetrics, createLogger, hashUserId } from '@llt/observability';
import { installInMemorySpanCapture } from '@llt/observability/testing';
import { describe, expect, it, vi } from 'vitest';
import { Broadcaster } from './broadcaster.js';
import { InMemoryDedupeStore } from './location/dedupe.js';
import { createLocationPipeline } from './location/pipeline.js';
import { InMemoryRateLimiter } from './ratelimit/token-bucket.js';

describe('Gateway OpenTelemetry spans & Prometheus metrics (§5.6)', () => {
  it('propagates trace context across Kafka into broadcaster and never puts lat, lng, or raw sub in span attributes or metric labels', async () => {
    const capture = installInMemorySpanCapture();
    try {
      const bus = new InMemoryEventBus(1);
      await bus.connect();

      const metrics = createGatewayMetrics('gateway-1');
      const logger = createLogger({ service: 'gateway-1', level: 'silent' });
      const rawSub = 'raw-secret-oidc-sub-alice-999';
      const rawLat = 23.022512;
      const rawLng = 72.571434;
      const nowMs = 1_800_000_000_000;

      const emit = vi.fn();
      const broadcaster = new Broadcaster({
        bus,
        io: { to: () => ({ emit }) as never },
        topic: TOPIC_NAMES.LOCATION_UPDATES,
        groupId: 'broadcaster-gateway-1',
        flushIntervalMs: 60_000,
        staleAfterMs: 30_000,
        logger,
        metrics,
        now: () => nowMs + 25,
      });
      await broadcaster.start();

      const handleUpdate = createLocationPipeline({
        bus,
        dedupe: new InMemoryDedupeStore(),
        limiter: new InMemoryRateLimiter({ refillPerSec: 10, burst: 10 }),
        topic: TOPIC_NAMES.LOCATION_UPDATES,
        maxClockSkewMs: 60_000,
        maxAgeMs: 60_000,
        logger,
        metrics,
        now: () => nowMs,
      });

      const ack = await handleUpdate(
        { sub: rawSub, displayName: 'Alice' },
        {
          eventId: crypto.randomUUID(),
          lat: rawLat,
          lng: rawLng,
          accuracyM: 10,
          headingDeg: 90,
          speedMps: 4.2,
          occurredAt: nowMs - 15,
          source: 'gps',
        },
      );
      expect(ack).toMatchObject({ ok: true });

      broadcaster.flush();
      expect(emit).toHaveBeenCalledWith('location:batch', expect.any(Array));

      const spans = capture.getSpans();
      const names = spans.map((s) => s.name);
      expect(names).toContain('socket location:update');
      expect(names).toContain('redis dedupe');
      expect(names).toContain('redis ratelimit');
      expect(names).toContain('kafka.produce');
      expect(names).toContain('kafka.consume');
      expect(names).toContain('socket.emit location:batch');

      const produceSpan = spans.find((s) => s.name === 'kafka.produce')!;
      const consumeSpan = spans.find((s) => s.name === 'kafka.consume')!;
      const emitSpan = spans.find((s) => s.name === 'socket.emit location:batch')!;

      // Distributed trace correlation: broadcaster's kafka.consume shares the producer's traceId,
      // and the batched socket.emit links back to kafka.consume.
      expect(consumeSpan.spanContext().traceId).toBe(produceSpan.spanContext().traceId);
      expect(
        emitSpan.links.some((l) => l.context.spanId === consumeSpan.spanContext().spanId),
      ).toBe(true);

      // Privacy assertion (§5.6): zero span attributes contain lat, lng, coordinates, or raw sub.
      for (const span of spans) {
        for (const [k, v] of Object.entries(span.attributes)) {
          expect(k.toLowerCase()).not.toContain('lat');
          expect(k.toLowerCase()).not.toContain('lng');
          const serialized = String(v);
          expect(serialized).not.toContain(rawSub);
          expect(serialized).not.toContain(String(rawLat));
          expect(serialized).not.toContain(String(rawLng));
        }
      }
      expect(produceSpan.attributes['messaging.kafka.message.key']).toBe(hashUserId(rawSub));

      // Metrics privacy & presence check.
      const promText = await metrics.registry.metrics();
      expect(promText).toContain('location_updates_total{result="ok",service="gateway-1"} 1');
      expect(promText).toContain('kafka_produce_duration_seconds_count{service="gateway-1"} 1');
      expect(promText).toContain('socket_emit_batch_size_count{service="gateway-1"} 1');
      expect(promText).not.toContain(rawSub);
      expect(promText).not.toContain(String(rawLat));
      expect(promText).not.toContain(String(rawLng));

      await broadcaster.stop();
    } finally {
      await capture.restore();
    }
  });

  it('[S4] uses fixed safe span status messages when JSON parsing or schema validation fails', async () => {
    const capture = installInMemorySpanCapture();
    try {
      const bus = new InMemoryEventBus(1);
      await bus.connect();
      const logger = createLogger({ service: 'gateway-1', level: 'silent' });
      const broadcaster = new Broadcaster({
        bus,
        io: { to: () => ({ emit: vi.fn() }) as never },
        topic: TOPIC_NAMES.LOCATION_UPDATES,
        groupId: 'broadcaster-gateway-1',
        flushIntervalMs: 60_000,
        staleAfterMs: 30_000,
        logger,
      });
      await broadcaster.start();

      // Malformed JSON containing sensitive coordinates and userId (Node 24 quotes input in SyntaxError)
      await bus.publish({
        topic: TOPIC_NAMES.LOCATION_UPDATES,
        key: 'user-secret-sub-42',
        value: '{"userId":"user-secret-sub-42","lat":23.022512,"lng":72.571434,broken',
      });
      // Valid JSON that fails Zod schema validation
      await bus.publish({
        topic: TOPIC_NAMES.LOCATION_UPDATES,
        key: 'user-secret-sub-42',
        value: JSON.stringify({ userId: 'user-secret-sub-42', lat: 23.022512, lng: 72.571434 }),
      });

      const consumeSpans = capture.getSpans().filter((s) => s.name === 'kafka.consume');
      expect(consumeSpans).toHaveLength(2);
      expect(consumeSpans[0]!.status.message).toBe('parse_error');
      expect(consumeSpans[1]!.status.message).toBe('schema_invalid');
      for (const span of consumeSpans) {
        const statusMsg = span.status.message ?? '';
        expect(statusMsg).not.toContain('23.022512');
        expect(statusMsg).not.toContain('72.571434');
        expect(statusMsg).not.toContain('user-secret-sub-42');
      }

      await broadcaster.stop();
    } finally {
      await capture.restore();
    }
  });
});
