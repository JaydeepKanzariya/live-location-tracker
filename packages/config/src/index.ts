import { hostname } from 'node:os';
import { DEFAULT_TIMINGS, TOPIC_NAMES } from '@llt/contracts';
import { z } from 'zod';

const booleanFromEnv = z.union([z.boolean(), z.string()]).transform((val) => {
  if (typeof val === 'boolean') return val;
  const normalized = val.trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
});

const csvList = z.string().transform((val) =>
  val
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean),
);

export const BaseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  OTEL_SERVICE_NAME: z.string().min(1).default('live-location-tracker'),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional().default(''),
  OTEL_SDK_DISABLED: booleanFromEnv.default(false),
});

/**
 * Local-development defaults. They are public (they're in this repo), so services
 * refuse to start in production while any of them is still in use.
 */
export const DEV_DEFAULTS = {
  SESSION_SECRET: 'dev-only-change-me',
  SESSION_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  OIDC_CLIENT_SECRET: 'location-tracker-secret',
  DATABASE_URL: 'postgres://tracker:tracker@localhost:5432/tracker',
  REDIS_URL: 'redis://localhost:6379',
} as const;

export const KafkaEnvSchema = z.object({
  KAFKA_BROKERS: csvList.default(['localhost:9092']),
  KAFKA_CLIENT_ID: z.string().min(1).default('live-location-tracker'),
  KAFKA_DRIVER: z.enum(['confluent', 'kafkajs']).default('confluent'),
  KAFKA_TOPIC: z.string().min(1).default(TOPIC_NAMES.LOCATION_UPDATES),
  KAFKA_PRESENCE_TOPIC: z.string().min(1).default(TOPIC_NAMES.PRESENCE_EVENTS),
  KAFKA_LAST_LOCATION_TOPIC: z.string().min(1).default(TOPIC_NAMES.USER_LAST_LOCATION),
  KAFKA_DLQ_TOPIC: z.string().min(1).default(TOPIC_NAMES.LOCATION_UPDATES_DLQ),
  KAFKA_TOPIC_PARTITIONS: z.coerce.number().int().positive().default(3),
  KAFKA_BROADCASTER_GROUP: z.string().min(1).default('broadcaster'),
  KAFKA_DB_WRITER_GROUP: z.string().min(1).default('location-db-writer'),
  KAFKA_PRESENCE_GROUP: z.string().min(1).default('presence-projector'),
  KAFKA_SSL: booleanFromEnv.default(false),
  KAFKA_SASL_MECHANISM: z.enum(['plain', 'scram-sha-256', 'scram-sha-512']).default('plain'),
  KAFKA_SASL_USERNAME: z.string().optional().default(''),
  KAFKA_SASL_PASSWORD: z.string().optional().default(''),
});

function isHttps(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

function isLocalHostname(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower === '127.0.0.1' ||
    lower === '[::1]' ||
    lower === '::1'
  );
}

function isLocalHostUrl(value: string): boolean {
  try {
    return isLocalHostname(new URL(value).hostname);
  } catch {
    return true; // an unparseable URL is not something to allow in production
  }
}

function isLocalBroker(broker: string): boolean {
  const trimmed = broker.trim();
  if (!trimmed) return true;
  // Support host:port and [::1]:port
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `tcp://${trimmed}`);
    return isLocalHostname(parsed.hostname);
  } catch {
    return true;
  }
}

function guardKafkaInProduction(
  cfg: { NODE_ENV: string; KAFKA_BROKERS: string[] },
  ctx: z.RefinementCtx,
): void {
  if (cfg.NODE_ENV !== 'production') return;
  for (const broker of cfg.KAFKA_BROKERS) {
    if (isLocalBroker(broker)) {
      ctx.addIssue({
        code: 'custom',
        path: ['KAFKA_BROKERS'],
        message: `KAFKA_BROKERS entry "${broker}" must not point to localhost in production`,
      });
    }
  }
}

function guardDatabaseInProduction(
  cfg: { NODE_ENV: string; DATABASE_URL: string },
  ctx: z.RefinementCtx,
): void {
  if (cfg.NODE_ENV !== 'production') return;
  if (cfg.DATABASE_URL === DEV_DEFAULTS.DATABASE_URL) {
    ctx.addIssue({
      code: 'custom',
      path: ['DATABASE_URL'],
      message:
        'DATABASE_URL is still the development default; set a real database URL in production',
    });
    return;
  }
  if (isLocalHostUrl(cfg.DATABASE_URL)) {
    ctx.addIssue({
      code: 'custom',
      path: ['DATABASE_URL'],
      message: 'DATABASE_URL must not point to localhost in production',
    });
  }
}

function guardRedisInProduction(
  cfg: { NODE_ENV: string; REDIS_URL: string },
  ctx: z.RefinementCtx,
): void {
  if (cfg.NODE_ENV !== 'production') return;
  if (cfg.REDIS_URL === DEV_DEFAULTS.REDIS_URL) {
    ctx.addIssue({
      code: 'custom',
      path: ['REDIS_URL'],
      message: 'REDIS_URL is still the development default; set a real Redis URL in production',
    });
    return;
  }
  if (isLocalHostUrl(cfg.REDIS_URL)) {
    ctx.addIssue({
      code: 'custom',
      path: ['REDIS_URL'],
      message: 'REDIS_URL must not point to localhost in production',
    });
  }
}

const trustProxyFromEnv = z.preprocess(
  (v): boolean | number | string[] => {
    if (typeof v === 'boolean' || typeof v === 'number') return v;
    if (Array.isArray(v)) return v.map((s) => String(s).trim()).filter(Boolean);
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (!trimmed || trimmed.toLowerCase() === 'false') return false;
      if (trimmed.toLowerCase() === 'true') return true;
      if (/^\d+$/.test(trimmed)) return Number(trimmed);
      return trimmed
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return false;
  },
  z.union([z.boolean(), z.number().int().nonnegative(), z.array(z.string().min(1)).min(1)]),
);

const GatewayEnvObjectSchema = BaseEnvSchema.extend(KafkaEnvSchema.shape).extend({
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  METRICS_PORT: z.coerce.number().int().min(0).max(65_535).default(9464),
  APP_BASE_URL: z.url().default('http://localhost:3000'),
  CORS_ALLOWED_ORIGINS: csvList.default(['http://localhost:5173', 'http://localhost:3000']),
  // Set behind a reverse proxy (Caddy/nginx) as `true`, hop count (`1`), or trusted IP/CIDR list.
  // Leave `false` when clients connect directly, otherwise `X-Forwarded-For` can be spoofed.
  TRUST_PROXY: trustProxyFromEnv.default(false),
  // Left unset => 'gateway-1' in development, the machine's hostname in production. Each pod
  // needs its own id: it names the pod's broadcaster consumer group, and two pods sharing one
  // group would split the location events between them instead of each seeing all of them.
  INSTANCE_ID: z.string().min(1).optional(),
  SESSION_SECRET: z.string().min(8).default(DEV_DEFAULTS.SESSION_SECRET),
  // 32 random bytes as hex (AES-256-GCM key for refresh tokens stored in Redis)
  SESSION_ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'must be 64 hex characters (32 bytes)')
    .default(DEV_DEFAULTS.SESSION_ENCRYPTION_KEY),
  SESSION_IDLE_TTL_MS: z.coerce.number().int().positive().default(1_800_000),
  SESSION_MAX_AGE_MS: z.coerce.number().int().positive().default(28_800_000),
  OIDC_ISSUER_URL: z.url().default('http://localhost:8080/realms/tracker'),
  OIDC_CLIENT_ID: z.string().min(1).default('location-tracker'),
  OIDC_CLIENT_SECRET: z.string().min(1).default(DEV_DEFAULTS.OIDC_CLIENT_SECRET),
  OIDC_SCOPES: z.string().min(1).default('openid profile email'),
  // Left unset => true in development (local Keycloak is plain http), false in production.
  OIDC_ALLOW_INSECURE: booleanFromEnv.optional(),
  REDIS_URL: z.string().min(1).default(DEV_DEFAULTS.REDIS_URL),
  // Socket.IO Redis adapter for cross-pod control events (logout / session expiry only;
  // live location fan-out stays strictly per-pod via Kafka). Defaults to true in production.
  SOCKET_REDIS_ADAPTER: booleanFromEnv.optional(),
  DATABASE_URL: z.string().min(1).default(DEV_DEFAULTS.DATABASE_URL),
  // Separate Postgres pools (#10) so login user upserts and history REST queries cannot starve each other.
  GATEWAY_AUTH_PG_POOL_MAX: z.coerce.number().int().positive().max(100).default(5),
  GATEWAY_HISTORY_PG_POOL_MAX: z.coerce.number().int().positive().max(100).default(10),
  LOCATION_SEND_INTERVAL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULT_TIMINGS.sendIntervalMs),
  LOCATION_MIN_INTERVAL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULT_TIMINGS.minIntervalMs),
  LOCATION_HEARTBEAT_MS: z.coerce.number().int().positive().default(DEFAULT_TIMINGS.heartbeatMs),
  LOCATION_STALE_FADE_MS: z.coerce.number().int().positive().default(DEFAULT_TIMINGS.staleFadeMs),
  LOCATION_STALE_AFTER_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULT_TIMINGS.serverStaleMs),
  LOCATION_CLIENT_REMOVE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULT_TIMINGS.clientRemoveMs),
  LOCATION_MAX_CLOCK_SKEW_MS: z.coerce.number().int().positive().default(60_000),
  // Oldest accepted `occurredAt`, measured against the server clock. Stops a client replaying
  // an old recording as if it were live. Bigger than the heartbeat so a briefly offline phone
  // can still send what it queued.
  LOCATION_MAX_AGE_MS: z.coerce.number().int().positive().default(60_000),
  LOCATION_DEDUPE_TTL_SEC: z.coerce.number().int().positive().default(300),
  // Plausibility check (plan 06/07): maximum implied speed (m/s) between consecutive updates.
  LOCATION_MAX_SPEED_MPS: z.coerce.number().positive().max(1_000).default(300),
  // TTL in seconds for `loc:last:<sub>` in Redis used by the plausibility check.
  LOCATION_LAST_TTL_SEC: z.coerce.number().int().positive().default(60),
  // Grace window (ms) after socket disconnect before checking `presence:sockets:<sub>` == 0.
  LOCATION_DISCONNECT_GRACE_MS: z.coerce.number().int().nonnegative().default(5_000),
  // HTTP / socket rate limits (Redis-backed so they hold across pods). `MAX` requests per `WINDOW_MS`.
  // `/auth/*` is limited per client IP (anonymous) or per user (signed in); history is per user;
  // Socket.IO handshakes are limited per client IP.
  RATE_LIMIT_AUTH_MAX: z.coerce.number().int().positive().default(30),
  RATE_LIMIT_AUTH_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_HISTORY_MAX: z.coerce.number().int().positive().default(30),
  RATE_LIMIT_HISTORY_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_SOCKET_HANDSHAKE_MAX: z.coerce.number().int().positive().default(60),
  RATE_LIMIT_SOCKET_HANDSHAKE_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
});

export const GatewayEnvSchema = GatewayEnvObjectSchema.superRefine((cfg, ctx) => {
  if (cfg.NODE_ENV !== 'production') return;
  // Production must never run with secrets or connection URLs published in this repository.
  for (const key of ['SESSION_SECRET', 'SESSION_ENCRYPTION_KEY', 'OIDC_CLIENT_SECRET'] as const) {
    if (cfg[key] === DEV_DEFAULTS[key]) {
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message: `${key} is still the development default; set a real secret in production`,
      });
    }
  }
  if (cfg.OIDC_ALLOW_INSECURE === true) {
    ctx.addIssue({
      code: 'custom',
      path: ['OIDC_ALLOW_INSECURE'],
      message: 'OIDC_ALLOW_INSECURE must not be true in production (the issuer must use https)',
    });
  }
  if (cfg.SESSION_SECRET.length < 32) {
    ctx.addIssue({
      code: 'custom',
      path: ['SESSION_SECRET'],
      message: 'SESSION_SECRET must be at least 32 characters in production',
    });
  }
  for (const key of ['APP_BASE_URL', 'OIDC_ISSUER_URL'] as const) {
    if (!isHttps(cfg[key])) {
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message: `${key} must be an https URL in production`,
      });
    }
  }
  // No localhost or plain-http origins in production. The development default list contains
  // localhost, so CORS_ALLOWED_ORIGINS has to be set explicitly there.
  for (const origin of cfg.CORS_ALLOWED_ORIGINS) {
    if (!isHttps(origin) || isLocalHostUrl(origin)) {
      ctx.addIssue({
        code: 'custom',
        path: ['CORS_ALLOWED_ORIGINS'],
        message: `CORS_ALLOWED_ORIGINS entry "${origin}" is not allowed in production (https and not localhost)`,
      });
    }
  }
  guardDatabaseInProduction(cfg, ctx);
  guardRedisInProduction(cfg, ctx);
  guardKafkaInProduction(cfg, ctx);
}).transform((cfg) => ({
  ...cfg,
  INSTANCE_ID: cfg.INSTANCE_ID ?? (cfg.NODE_ENV === 'production' ? hostname() : 'gateway-1'),
  OIDC_ALLOW_INSECURE: cfg.OIDC_ALLOW_INSECURE ?? cfg.NODE_ENV !== 'production',
  SOCKET_REDIS_ADAPTER: cfg.SOCKET_REDIS_ADAPTER ?? cfg.NODE_ENV === 'production',
}));

export const HistoryWriterEnvSchema = BaseEnvSchema.extend(KafkaEnvSchema.shape)
  .extend({
    METRICS_PORT: z.coerce.number().int().min(0).max(65_535).default(9465),
    DATABASE_URL: z.string().min(1).default(DEV_DEFAULTS.DATABASE_URL),
    DB_BATCH_MAX_SIZE: z.coerce.number().int().positive().max(5_000).default(500),
    HISTORY_MIN_DISTANCE_M: z.coerce.number().nonnegative().default(10),
    HISTORY_MIN_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
    // Postgres pool timeouts. A hung query (half-open TCP, lock wait) never rejects without them,
    // so the pause/backoff/heartbeat logic would never run. Defaults sit far above a normal
    // 500-row batch write (tens of milliseconds): lock < statement < client query timeout.
    DB_QUERY_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
    DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(25_000),
    DB_LOCK_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.DB_STATEMENT_TIMEOUT_MS >= cfg.DB_QUERY_TIMEOUT_MS) {
      ctx.addIssue({
        code: 'custom',
        path: ['DB_STATEMENT_TIMEOUT_MS'],
        message: 'DB_STATEMENT_TIMEOUT_MS must be lower than DB_QUERY_TIMEOUT_MS',
      });
    }
    if (cfg.DB_LOCK_TIMEOUT_MS >= cfg.DB_STATEMENT_TIMEOUT_MS) {
      ctx.addIssue({
        code: 'custom',
        path: ['DB_LOCK_TIMEOUT_MS'],
        message: 'DB_LOCK_TIMEOUT_MS must be lower than DB_STATEMENT_TIMEOUT_MS',
      });
    }
    guardDatabaseInProduction(cfg, ctx);
    guardKafkaInProduction(cfg, ctx);
  });

export const PresenceProjectorEnvSchema = BaseEnvSchema.extend(KafkaEnvSchema.shape)
  .extend({
    METRICS_PORT: z.coerce.number().int().min(0).max(65_535).default(9466),
    REDIS_URL: z.string().min(1).default(DEV_DEFAULTS.REDIS_URL),
    LOCATION_STALE_AFTER_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_TIMINGS.serverStaleMs),
    LOCATION_STALE_SWEEP_MS: z.coerce.number().int().positive().default(5_000),
    // Leader lease TTL (ms) for multi-replica stale sweeps (#8: Redis SET NX PX lock).
    PRESENCE_LEADER_LOCK_TTL_MS: z.coerce.number().int().positive().default(15_000),
    // TTL in seconds for `presence:user:<sub>` hash in Redis (plan 07: 35 s).
    PRESENCE_USER_TTL_SEC: z.coerce.number().int().positive().default(35),
  })
  .superRefine((cfg, ctx) => {
    guardRedisInProduction(cfg, ctx);
    guardKafkaInProduction(cfg, ctx);
  });

export const SimulatorEnvSchema = BaseEnvSchema.extend(KafkaEnvSchema.shape).extend({
  SIM_CENTER_LAT: z.coerce.number().min(-90).max(90).default(23.0225),
  SIM_CENTER_LNG: z.coerce.number().min(-180).max(180).default(72.5714),
});

export type GatewayEnv = z.infer<typeof GatewayEnvSchema>;
export type HistoryWriterEnv = z.infer<typeof HistoryWriterEnvSchema>;
export type PresenceProjectorEnv = z.infer<typeof PresenceProjectorEnvSchema>;
export type SimulatorEnv = z.infer<typeof SimulatorEnvSchema>;

export function loadConfig<TSchema extends z.ZodType>(
  schema: TSchema,
  env: Record<string, string | undefined> = process.env,
): z.infer<TSchema> {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}
