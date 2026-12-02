import { HistoryWriterEnvSchema, loadConfig } from '@llt/config';
import { describe, expect, it } from 'vitest';
import { buildHistoryWriterPoolConfig } from './pool.js';

describe('buildHistoryWriterPoolConfig', () => {
  it('[A4] sets query, statement and lock timeouts from config (defaults and overrides)', () => {
    const defaults = buildHistoryWriterPoolConfig(loadConfig(HistoryWriterEnvSchema, {}));
    expect(defaults.query_timeout).toBe(30_000);
    expect(defaults.statement_timeout).toBe(25_000);
    expect(defaults.lock_timeout).toBe(10_000);
    expect(defaults.connectionTimeoutMillis).toBe(5_000);

    const tuned = buildHistoryWriterPoolConfig(
      loadConfig(HistoryWriterEnvSchema, {
        DB_QUERY_TIMEOUT_MS: '60000',
        DB_STATEMENT_TIMEOUT_MS: '50000',
        DB_LOCK_TIMEOUT_MS: '5000',
      }),
    );
    expect(tuned.query_timeout).toBe(60_000);
    expect(tuned.statement_timeout).toBe(50_000);
    expect(tuned.lock_timeout).toBe(5_000);
  });
});
