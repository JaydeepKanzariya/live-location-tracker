#!/usr/bin/env node
/**
 * Same-machine end-to-end latency & cross-pod fan-out probe (§5.9).
 *
 * Runs on the load generator alongside Artillery so sender and receiver share the exact same
 * monotonic clock (`performance.now()`), avoiding host-to-host clock skew.
 *
 * Reads the 2 dedicated probe sessions from `probe-sessions.json` (never shared with Artillery
 * VUs, B5), verifies both receive `session:ready`, emits `location:update` every 3 s for
 * `PROBE_DURATION_SEC` (default 660 s), and prints p50 / p95 / p99 e2e latency plus ack counts.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { io } from 'socket.io-client';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_BASE_URL = (process.env['APP_BASE_URL'] ?? '').replace(/\/+$/, '');
const DURATION_SEC = Number(process.env['PROBE_DURATION_SEC'] ?? 660);
const INTERVAL_MS = Number(process.env['PROBE_INTERVAL_MS'] ?? 3_000);
const PROBE_SESSIONS_PATH = path.join(__dirname, 'probe-sessions.json');

if (!APP_BASE_URL) {
  console.error('ERROR: APP_BASE_URL is required (e.g. https://app.example.com)');
  process.exit(1);
}
if (!fs.existsSync(PROBE_SESSIONS_PATH)) {
  console.error(`ERROR: ${PROBE_SESSIONS_PATH} not found; run \`npm run provision\` first`);
  process.exit(1);
}

const probeSessions = JSON.parse(fs.readFileSync(PROBE_SESSIONS_PATH, 'utf8'));
if (probeSessions.length < 2) {
  console.error('ERROR: need 2 dedicated probe sessions in probe-sessions.json');
  process.exit(1);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function connectAuthenticatedClient(session) {
  return new Promise((resolve, reject) => {
    const socket = io(APP_BASE_URL, {
      transports: ['websocket'],
      extraHeaders: {
        origin: APP_BASE_URL,
        cookie: session.cookie,
      },
      reconnection: true,
    });
    const timer = setTimeout(
      () => reject(new Error(`session:ready timeout for ${session.username}`)),
      15_000,
    );
    socket.once('session:ready', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function main() {
  const [senderSession, receiverSession] = probeSessions;
  const [sender, receiver] = await Promise.all([
    connectAuthenticatedClient(senderSession),
    connectAuthenticatedClient(receiverSession),
  ]);

  const sentAtByEventId = new Map();
  const latenciesMs = [];
  const ackCounts = { ok: 0, duplicate: 0, rate_limited: 0, unavailable: 0, invalid: 0, other: 0 };
  let reconnects = 0;

  receiver.io.on('reconnect', () => {
    reconnects += 1;
  });

  receiver.on('location:batch', (batch) => {
    const nowPerf = performance.now();
    for (const entry of batch) {
      const sentPerf = sentAtByEventId.get(entry.eventId);
      if (sentPerf !== undefined) {
        latenciesMs.push(nowPerf - sentPerf);
        sentAtByEventId.delete(entry.eventId);
      }
    }
  });

  let lat = 23.0225;
  let lng = 72.5714;
  const endTime = Date.now() + DURATION_SEC * 1_000;

  console.log(
    `Running same-machine e2e latency probe (${senderSession.username} -> ${receiverSession.username}) for ${DURATION_SEC}s against ${APP_BASE_URL}...`,
  );
  while (Date.now() < endTime) {
    lat += 0.00003;
    lng += 0.00003;
    const eventId = crypto.randomUUID();
    sentAtByEventId.set(eventId, performance.now());

    await new Promise((resolve) => {
      sender.timeout(5_000).emit(
        'location:update',
        {
          eventId,
          lat,
          lng,
          accuracyM: 8,
          headingDeg: 45,
          speedMps: 1.4,
          occurredAt: Date.now(),
          source: 'simulated',
        },
        (err, ack) => {
          if (err || !ack) {
            ackCounts.unavailable += 1;
          } else if (ack.ok && ack.duplicate) {
            ackCounts.duplicate += 1;
          } else if (ack.ok) {
            ackCounts.ok += 1;
          } else if (ack.code === 'RATE_LIMITED') {
            ackCounts.rate_limited += 1;
          } else if (ack.code === 'UNAVAILABLE') {
            ackCounts.unavailable += 1;
          } else if (ack.code === 'INVALID_PAYLOAD') {
            ackCounts.invalid += 1;
          } else {
            ackCounts.other += 1;
          }
          resolve();
        },
      );
    });

    await new Promise((r) => setTimeout(r, INTERVAL_MS));
  }

  await new Promise((r) => setTimeout(r, 1_000));
  sender.close();
  receiver.close();

  latenciesMs.sort((a, b) => a - b);
  const summary = {
    samples: latenciesMs.length,
    p50Ms: Number(percentile(latenciesMs, 50).toFixed(2)),
    p95Ms: Number(percentile(latenciesMs, 95).toFixed(2)),
    p99Ms: Number(percentile(latenciesMs, 99).toFixed(2)),
    maxMs: Number((latenciesMs[latenciesMs.length - 1] ?? 0).toFixed(2)),
    ackCounts,
    receiverReconnects: reconnects,
  };
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
