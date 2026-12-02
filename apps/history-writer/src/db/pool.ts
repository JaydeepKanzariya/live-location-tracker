import type { HistoryWriterEnv } from '@llt/config';
import type pg from 'pg';

/**
 * Postgres pool settings for the history-writer.
 *
 * Without `query_timeout` / `statement_timeout` / `lock_timeout` a hung query (half-open TCP,
 * lock wait) never rejects, so the writer's pause + backoff + heartbeat path never runs and the
 * partition stalls forever. With them, a hang becomes a normal (transient) error and lag is the
 * visible signal.
 */
export function buildHistoryWriterPoolConfig(
  config: Pick<
    HistoryWriterEnv,
    'DATABASE_URL' | 'DB_QUERY_TIMEOUT_MS' | 'DB_STATEMENT_TIMEOUT_MS' | 'DB_LOCK_TIMEOUT_MS'
  >,
): pg.PoolConfig {
  return {
    connectionString: config.DATABASE_URL,
    max: 10,
    connectionTimeoutMillis: 5_000,
    query_timeout: config.DB_QUERY_TIMEOUT_MS,
    statement_timeout: config.DB_STATEMENT_TIMEOUT_MS,
    lock_timeout: config.DB_LOCK_TIMEOUT_MS,
  };
}
