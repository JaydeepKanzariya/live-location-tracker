import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  GatewayEnvSchema,
  HistoryWriterEnvSchema,
  PresenceProjectorEnvSchema,
  loadConfig,
} from './index.js';

// Regression guard: a production Compose service whose environment fails its own config schema
// only shows up on the first real deploy (db-migrate once lacked KAFKA_BROKERS). Resolve each
// service's environment the way Compose would and load it through the real schema.

const composePath = fileURLToPath(
  new URL('../../../infra/compose/docker-compose.prod.yml', import.meta.url),
);
const envExamplePath = fileURLToPath(new URL('../../../.env.production.example', import.meta.url));

function parseEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (match) out[match[1] as string] = match[2] as string;
  }
  return out;
}

// Values that must be well-formed (not the REPLACE_ placeholders) for the schemas to accept them.
const SECRET_OVERRIDES: Record<string, string> = {
  SESSION_SECRET: 'test-session-secret-that-is-long-enough-0123456789',
  SESSION_ENCRYPTION_KEY: 'a'.repeat(64),
  OIDC_CLIENT_SECRET: 'test-oidc-client-secret-0123456789',
  POSTGRES_PASSWORD: 'test-postgres-password',
  REDIS_PASSWORD: 'test-redis-password',
};

const vars: Record<string, string> = {
  ...parseEnvFile(envExamplePath),
  APP_DOMAIN: 'app.livetrack.test',
  AUTH_DOMAIN: 'auth.livetrack.test',
  ...SECRET_OVERRIDES,
};

function interpolate(value: string): string {
  return value.replace(
    /\$\{([A-Z0-9_]+)(?::?[-?]([^}]*))?\}/g,
    (_match, name: string, fallback: string | undefined) => vars[name] ?? fallback ?? '',
  );
}

interface ComposeFile {
  services: Record<string, { environment?: Record<string, string | number | boolean> }>;
}

const compose = parse(readFileSync(composePath, 'utf8'), { merge: true }) as ComposeFile;

function resolvedEnv(service: string): Record<string, string> {
  const env = compose.services[service]?.environment;
  if (!env) throw new Error(`service ${service} has no environment in the production compose file`);
  return Object.fromEntries(
    Object.entries(env).map(([key, value]) => [key, interpolate(String(value))]),
  );
}

const CASES = [
  ['gateway-1', GatewayEnvSchema],
  ['gateway-2', GatewayEnvSchema],
  ['history-writer', HistoryWriterEnvSchema],
  ['db-migrate', HistoryWriterEnvSchema],
  ['presence-projector-1', PresenceProjectorEnvSchema],
  ['presence-projector-2', PresenceProjectorEnvSchema],
] as const;

describe('production compose environments load through their config schema', () => {
  it.each(CASES)('%s', (service, schema) => {
    const env = resolvedEnv(service);
    expect(env['NODE_ENV']).toBe('production');
    expect(() => loadConfig(schema, env)).not.toThrow();
  });
});
