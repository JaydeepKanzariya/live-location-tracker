import { LocationUpdatedEventSchema, haversineMeters, type SessionUser } from '@llt/contracts';
import { InMemoryEventBus } from '@llt/kafka';
import { createLogger } from '@llt/observability';
import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { InMemoryRateLimiter } from '../ratelimit/token-bucket.js';
import { InMemoryDedupeStore } from './dedupe.js';
import { createLocationPipeline } from './pipeline.js';
import { InMemoryPlausibilityStore } from './plausibility.js';

const alice: SessionUser = { sub: 'alice-sub', displayName: 'Alice' };
const NOW = 1_800_000_000_000;

function validPayload(overrides: Record<string, unknown> = {}) {
  return {
    eventId: crypto.randomUUID(),
    lat: 23.0225,
    lng: 72.5714,
    accuracyM: 12,
    headingDeg: null,
    speedMps: null,
    occurredAt: NOW - 100,
    source: 'gps',
    ...overrides,
  };
}

async function setup(limiter = new InMemoryRateLimiter({ refillPerSec: 1, burst: 3 }, () => NOW)) {
  const bus = new InMemoryEventBus(3);
  await bus.connect();
  const received: { key: string | null; value: string | null; headers: Record<string, string> }[] =
    [];
  await bus.subscribe({ groupId: 'test', topics: ['location-updates'] }, async (m) => {
    received.push({ key: m.key, value: m.value, headers: m.headers });
  });
  const handle = createLocationPipeline({
    bus,
    dedupe: new InMemoryDedupeStore(),
    limiter,
    topic: 'location-updates',
    maxClockSkewMs: 60_000,
    maxAgeMs: 60_000,
    logger: createLogger({ service: 'test', level: 'silent' }),
    now: () => NOW,
  });
  return { handle, received, bus };
}

describe('location pipeline', () => {
  it('accepts a valid update, enriches it from the session and produces one record', async () => {
    const { handle, received } = await setup();
    const payload = validPayload();
    const ack = await handle(alice, payload);

    expect(ack).toMatchObject({
      ok: true,
      partition: expect.any(Number),
      offset: expect.any(String),
    });
    expect(received).toHaveLength(1);
    expect(received[0]?.key).toBe('alice-sub');
    const event = LocationUpdatedEventSchema.parse(JSON.parse(received[0]?.value ?? ''));
    expect(event.userId).toBe('alice-sub');
    expect(event.displayName).toBe('Alice');
    expect(event.receivedAt).toBe(NOW);
    expect(event.eventId).toBe(payload.eventId);
    expect(received[0]?.headers['event-type']).toBe('location.updated');
  });

  it("SPOOFING: a payload that carries someone else's userId is rejected and nothing is produced", async () => {
    const { handle, received } = await setup();
    const ack = await handle(alice, validPayload({ userId: 'bob-sub' }));
    expect(ack).toEqual({ ok: false, code: 'INVALID_PAYLOAD' });
    expect(received).toHaveLength(0);
  });

  it('DUPLICATE: the same eventId twice gives one record and a duplicate ack', async () => {
    const { handle, received } = await setup();
    const payload = validPayload();
    const first = await handle(alice, payload);
    const second = await handle(alice, payload);
    expect(first.ok && 'partition' in first).toBe(true);
    expect(second).toEqual({ ok: true, duplicate: true });
    expect(received).toHaveLength(1);
  });

  it.each([
    ['latitude 91', { lat: 91 }],
    ['longitude -181', { lng: -181 }],
    ['NaN latitude', { lat: Number.NaN }],
    ['numbers sent as strings', { lat: '23.0', lng: '72.5' }],
    ['missing eventId', { eventId: undefined }],
    ['eventId not a UUID', { eventId: 'abc' }],
    ['unknown key', { extra: 1 }],
    ['negative accuracy', { accuracyM: -5 }],
    ['clock far in the future', { occurredAt: NOW + 10 * 60_000 }],
    ['older than the max age (replayed recording)', { occurredAt: NOW - 60_001 }],
  ])('INVALID: %s is rejected and nothing is produced', async (_name, override) => {
    const { handle, received } = await setup();
    const ack = await handle(alice, validPayload(override));
    expect(ack).toEqual({ ok: false, code: 'INVALID_PAYLOAD' });
    expect(received).toHaveLength(0);
  });

  it.each([null, undefined, 'text', 42, []])(
    'INVALID: non-object payload %j is rejected',
    async (p) => {
      const { handle, received } = await setup();
      expect(await handle(alice, p)).toEqual({ ok: false, code: 'INVALID_PAYLOAD' });
      expect(received).toHaveLength(0);
    },
  );

  it('RATE LIMIT: 5 updates at once -> 3 accepted (burst), 2 RATE_LIMITED with retryAfterMs', async () => {
    const { handle, received } = await setup();
    const acks = [];
    for (let i = 0; i < 5; i++) acks.push(await handle(alice, validPayload()));
    expect(acks.filter((a) => a.ok)).toHaveLength(3);
    const limited = acks.filter((a) => !a.ok);
    expect(limited).toHaveLength(2);
    for (const a of limited) {
      expect(a).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
      expect((a as { retryAfterMs: number }).retryAfterMs).toBeGreaterThan(0);
    }
    expect(received).toHaveLength(3);
  });

  it('RATE LIMIT: limits are per user, so bob is not slowed down by alice', async () => {
    const { handle } = await setup();
    for (let i = 0; i < 5; i++) await handle(alice, validPayload());
    const bobAck = await handle({ sub: 'bob-sub', displayName: 'Bob' }, validPayload());
    expect(bobAck.ok).toBe(true);
  });

  it('RETRY: a rate-limited update is not remembered as a duplicate, so the retry works later', async () => {
    let t = NOW;
    const limiter = new InMemoryRateLimiter({ refillPerSec: 1, burst: 1 }, () => t);
    const { handle, received } = await setup(limiter);
    await handle(alice, validPayload()); // uses the only token
    const retried = validPayload();
    expect(await handle(alice, retried)).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
    t += 1_500; // a token has refilled
    const again = await handle(alice, retried); // same eventId
    expect(again).toMatchObject({ ok: true, partition: expect.any(Number) });
    expect(received).toHaveLength(2);
  });

  it('AGE: exactly at the max age is accepted, one millisecond older is not', async () => {
    const { handle, received } = await setup();
    expect(await handle(alice, validPayload({ occurredAt: NOW - 60_000 }))).toMatchObject({
      ok: true,
    });
    expect(await handle(alice, validPayload({ occurredAt: NOW - 60_001 }))).toEqual({
      ok: false,
      code: 'INVALID_PAYLOAD',
    });
    expect(received).toHaveLength(1);
  });

  it('IN-FLIGHT: a retry that arrives while the first attempt is still publishing is told to retry, not "duplicate"', async () => {
    const { handle, bus, received } = await setup();
    const realPublish = bus.publish.bind(bus);
    let failFirst!: (err: Error) => void;
    vi.spyOn(bus, 'publish').mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failFirst = reject;
        }),
    );
    const payload = validPayload();

    const first = handle(alice, payload); // stuck inside publish
    await vi.waitFor(() => expect(failFirst).toBeTypeOf('function'));

    // The retry must NOT be acked as a duplicate: the first attempt may still fail.
    expect(await handle(alice, payload)).toEqual({
      ok: false,
      code: 'UNAVAILABLE',
      retryAfterMs: 1_000,
    });

    failFirst(new Error('broker down'));
    expect(await first).toEqual({ ok: false, code: 'UNAVAILABLE' });

    // The first attempt failed, so the client's next retry goes through: nothing was lost.
    vi.mocked(bus.publish).mockImplementation(realPublish);
    expect(await handle(alice, payload)).toMatchObject({ ok: true, partition: expect.any(Number) });
    expect(received).toHaveLength(1);
  });

  it('IN-FLIGHT: once the first attempt succeeded, later retries are true duplicates', async () => {
    const { handle, received } = await setup();
    const payload = validPayload();
    await handle(alice, payload);
    expect(await handle(alice, payload)).toEqual({ ok: true, duplicate: true });
    expect(received).toHaveLength(1);
  });

  it("SCOPE: dedupe ids belong to one user, so bob cannot use alice's eventId to block or probe her", async () => {
    const { handle, received } = await setup();
    const payload = validPayload();
    expect(await handle(alice, payload)).toMatchObject({ ok: true, partition: expect.any(Number) });
    // Same eventId from another user is a different update, not a duplicate.
    const bob: SessionUser = { sub: 'bob-sub', displayName: 'Bob' };
    expect(await handle(bob, payload)).toMatchObject({ ok: true, partition: expect.any(Number) });
    expect(received).toHaveLength(2);
  });

  it('a failure while remembering a produced update still acks success (it is in Kafka)', async () => {
    const bus = new InMemoryEventBus(3);
    await bus.connect();
    const dedupe = new InMemoryDedupeStore();
    vi.spyOn(dedupe, 'complete').mockRejectedValue(new Error('redis down'));
    const handle = createLocationPipeline({
      bus,
      dedupe,
      limiter: new InMemoryRateLimiter({ refillPerSec: 1, burst: 3 }, () => NOW),
      topic: 'location-updates',
      maxClockSkewMs: 60_000,
      maxAgeMs: 60_000,
      logger: createLogger({ service: 'test', level: 'silent' }),
      now: () => NOW,
    });
    expect(await handle(alice, validPayload())).toMatchObject({
      ok: true,
      partition: expect.any(Number),
    });
  });

  it('UNAVAILABLE: when the dedupe store itself fails the client gets UNAVAILABLE and nothing is produced', async () => {
    const bus = new InMemoryEventBus(3);
    await bus.connect();
    const publish = vi.spyOn(bus, 'publish');
    const dedupe = new InMemoryDedupeStore();
    vi.spyOn(dedupe, 'claim').mockRejectedValue(new Error('redis down'));
    const handle = createLocationPipeline({
      bus,
      dedupe,
      limiter: new InMemoryRateLimiter({ refillPerSec: 1, burst: 3 }, () => NOW),
      topic: 'location-updates',
      maxClockSkewMs: 60_000,
      maxAgeMs: 60_000,
      logger: createLogger({ service: 'test', level: 'silent' }),
      now: () => NOW,
    });
    expect(await handle(alice, validPayload())).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(publish).not.toHaveBeenCalled();
  });

  it('UNAVAILABLE: when Kafka fails the client gets UNAVAILABLE and the retry is not "duplicate"', async () => {
    const { handle, bus } = await setup();
    const publish = vi.spyOn(bus, 'publish').mockRejectedValueOnce(new Error('broker down'));
    const payload = validPayload();
    expect(await handle(alice, payload)).toEqual({ ok: false, code: 'UNAVAILABLE' });
    publish.mockRestore();
    const retry = await handle(alice, payload);
    expect(retry).toMatchObject({ ok: true, partition: expect.any(Number) });
  });

  describe('plausibility check (implied speed <= maxSpeedMps)', () => {
    it('accepts first update, accepts at exact 300 m/s limit, rejects just over and teleports, and releases dedupe key', async () => {
      let clock = NOW;
      const bus = new InMemoryEventBus(3);
      await bus.connect();
      const plausibility = new InMemoryPlausibilityStore();
      const dedupe = new InMemoryDedupeStore();
      const limiter = new InMemoryRateLimiter({ refillPerSec: 10, burst: 10 }, () => clock);

      const handle = createLocationPipeline({
        bus,
        dedupe,
        limiter,
        plausibility,
        topic: 'location-updates',
        maxClockSkewMs: 60_000,
        maxAgeMs: 60_000,
        maxSpeedMps: 300,
        logger: createLogger({ service: 'test', level: 'silent' }),
        now: () => clock,
      });

      // 1. First update (no previous position) passes and saves loc:last:alice-sub
      expect(
        await handle(alice, validPayload({ lat: 0, lng: 0, occurredAt: clock })),
      ).toMatchObject({
        ok: true,
      });
      expect(await plausibility.getLast(alice.sub)).toEqual({ lat: 0, lng: 0, receivedAt: clock });

      // 2. Teleport (Ahmedabad ~2,500 km away 3 s later) is rejected; dedupe key released; loc:last unchanged
      clock += 3_000;
      const teleportEventId = crypto.randomUUID();
      expect(
        await handle(
          alice,
          validPayload({ eventId: teleportEventId, lat: 23.0225, lng: 72.5714, occurredAt: clock }),
        ),
      ).toEqual({ ok: false, code: 'INVALID_PAYLOAD' });
      expect(await plausibility.getLast(alice.sub)).toEqual({
        lat: 0,
        lng: 0,
        receivedAt: NOW,
      });

      // Because dedupe was released on rejection, reusing `teleportEventId` with a valid coordinate succeeds!
      const metersPerDeg = haversineMeters({ lat: 0, lng: 0 }, { lat: 1, lng: 0 });
      // Over 10 s total elapsed from NOW, 3,000 m === 300 m/s.
      clock = NOW + 10_000;
      const exactDeg = 3_000 / metersPerDeg;
      const exactDist = haversineMeters({ lat: 0, lng: 0 }, { lat: exactDeg, lng: 0 });
      const atLimitLat = exactDeg * (2_999.999 / exactDist);
      const justOverLat = exactDeg * (3_005 / exactDist);

      // 3. Just over 300 m/s -> INVALID_PAYLOAD
      expect(
        await handle(alice, validPayload({ lat: justOverLat, lng: 0, occurredAt: clock })),
      ).toEqual({ ok: false, code: 'INVALID_PAYLOAD' });

      // 4. Right at 300 m/s -> accepted (reusing teleportEventId proves dedupe was released)
      expect(
        await handle(
          alice,
          validPayload({ eventId: teleportEventId, lat: atLimitLat, lng: 0, occurredAt: clock }),
        ),
      ).toMatchObject({ ok: true });
    });

    it('does NOT update loc:last when Kafka publish fails', async () => {
      const bus = new InMemoryEventBus(3);
      await bus.connect();
      vi.spyOn(bus, 'publish').mockRejectedValueOnce(new Error('broker down'));
      const plausibility = new InMemoryPlausibilityStore();

      const handle = createLocationPipeline({
        bus,
        dedupe: new InMemoryDedupeStore(),
        limiter: new InMemoryRateLimiter({ refillPerSec: 10, burst: 10 }, () => NOW),
        plausibility,
        topic: 'location-updates',
        maxClockSkewMs: 60_000,
        maxAgeMs: 60_000,
        logger: createLogger({ service: 'test', level: 'silent' }),
        now: () => NOW,
      });

      expect(await handle(alice, validPayload())).toEqual({ ok: false, code: 'UNAVAILABLE' });
      expect(await plausibility.getLast(alice.sub)).toBeNull();
    });

    it('logs WARN and fails open (never drops updates silently) when Redis plausibility store errors', async () => {
      const lines: string[] = [];
      const dest = new Writable({
        write(chunk, _enc, cb) {
          lines.push(chunk.toString());
          cb();
        },
      });
      const warnLogger = createLogger({ service: 'test', level: 'warn', destination: dest });

      const bus = new InMemoryEventBus(3);
      await bus.connect();
      const plausibility = new InMemoryPlausibilityStore();
      vi.spyOn(plausibility, 'getLast').mockRejectedValueOnce(new Error('redis timeout'));
      vi.spyOn(plausibility, 'setLast').mockRejectedValueOnce(new Error('redis timeout'));

      const handle = createLocationPipeline({
        bus,
        dedupe: new InMemoryDedupeStore(),
        limiter: new InMemoryRateLimiter({ refillPerSec: 10, burst: 10 }, () => NOW),
        plausibility,
        topic: 'location-updates',
        maxClockSkewMs: 60_000,
        maxAgeMs: 60_000,
        logger: warnLogger,
        now: () => NOW,
      });

      const ack = await handle(alice, validPayload());
      expect(ack).toMatchObject({ ok: true, partition: expect.any(Number) });
      // Both the read failure and the post-ack write failure must be logged at WARN (never silent).
      expect(lines.length).toBeGreaterThanOrEqual(2);
      expect(lines.some((l) => l.includes('failing open'))).toBe(true);
    });
  });
});
