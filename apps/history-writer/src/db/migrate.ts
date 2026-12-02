import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HistoryWriterEnvSchema, loadConfig } from '@llt/config';
import { createLogger } from '@llt/observability';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** Resolves `apps/history-writer/drizzle` whether run from `src/db` (tsx) or `dist/db` (node). */
export const DEFAULT_MIGRATIONS_FOLDER = path.resolve(__dirname, '..', '..', 'drizzle');

/**
 * Applies Drizzle SQL migrations (TimescaleDB + PostGIS schema, hypertable, compression,
 * retention). Run as a separate one-shot command before starting services — never on app boot.
 */
export async function runMigrations(
  databaseUrl: string,
  migrationsFolder = DEFAULT_MIGRATIONS_FOLDER,
): Promise<void> {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const db = drizzle(pool);
    await migrate(db, { migrationsFolder });
  } finally {
    await pool.end();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const config = loadConfig(HistoryWriterEnvSchema);
  const logger = createLogger({ service: 'db-migrate', level: config.LOG_LEVEL });
  runMigrations(config.DATABASE_URL)
    .then(() => {
      logger.info('database migrations applied');
    })
    .catch((err: unknown) => {
      logger.fatal(
        { err: err instanceof Error ? err.message : String(err) },
        'database migration failed',
      );
      process.exit(1);
    });
}
