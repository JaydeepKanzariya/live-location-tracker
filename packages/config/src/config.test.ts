import { hostname } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  GatewayEnvSchema,
  HistoryWriterEnvSchema,
  PresenceProjectorEnvSchema,
  loadConfig,
} from './index.js';

describe('@llt/config', () => {
  it('loads gateway defaults cleanly from an empty env', () => {
    const cfg = loadConfig(GatewayEnvSchema, {});
    expect(cfg.PORT).toBe(3000);
    expect(cfg.KAFKA_BROKERS).toEqual(['localhost:9092']);
    expect(cfg.KAFKA_DB_WRITER_GROUP).toBe('location-db-writer');
    expect(cfg.LOCATION_HEARTBEAT_MS).toBe(15_000);
    expect(cfg.LOCATION_STALE_AFTER_MS).toBe(30_000);
    expect(cfg.LOCATION_CLIENT_REMOVE_MS).toBe(35_000);
    expect(cfg.LOCATION_MAX_SPEED_MPS).toBe(300);
    expect(cfg.LOCATION_LAST_TTL_SEC).toBe(60);
    expect(cfg.LOCATION_DISCONNECT_GRACE_MS).toBe(5_000);
  });

  it('parses comma-separated brokers and boolean flags', () => {
    const cfg = loadConfig(GatewayEnvSchema, {
      KAFKA_BROKERS: 'broker1:9092, broker2:9092',
      KAFKA_SSL: 'true',
      OIDC_ALLOW_INSECURE: 'false',
    });
    expect(cfg.KAFKA_BROKERS).toEqual(['broker1:9092', 'broker2:9092']);
    expect(cfg.KAFKA_SSL).toBe(true);
    expect(cfg.OIDC_ALLOW_INSECURE).toBe(false);
  });

  it('rejects invalid port or malformed OIDC issuer URL', () => {
    expect(() =>
      loadConfig(GatewayEnvSchema, { PORT: '99999', OIDC_ISSUER_URL: 'not-a-url' }),
    ).toThrow(/Invalid configuration/);
  });

  describe('production guards', () => {
    const realSecrets = {
      NODE_ENV: 'production',
      SESSION_SECRET: 'a-long-random-production-secret-0123456789', // 42 chars (minimum is 32)
      SESSION_ENCRYPTION_KEY: 'ab'.repeat(32),
      OIDC_CLIENT_SECRET: 'real-client-secret',
      OIDC_ISSUER_URL: 'https://auth.example.com/realms/tracker',
      APP_BASE_URL: 'https://tracker.example.com',
      CORS_ALLOWED_ORIGINS: 'https://tracker.example.com',
      DATABASE_URL: 'postgres://prod_user:strong_password@timescaledb:5432/tracker',
      REDIS_URL: 'redis://:strong_password@redis:6379',
      KAFKA_BROKERS: 'kafka:29092',
    };

    it('accepts production when real secrets and non-localhost backends are set, and defaults OIDC_ALLOW_INSECURE to false', () => {
      const cfg = loadConfig(GatewayEnvSchema, realSecrets);
      expect(cfg.OIDC_ALLOW_INSECURE).toBe(false);
    });

    it('defaults OIDC_ALLOW_INSECURE to true in development (local Keycloak is http)', () => {
      expect(loadConfig(GatewayEnvSchema, {}).OIDC_ALLOW_INSECURE).toBe(true);
    });

    it.each([
      'SESSION_SECRET',
      'SESSION_ENCRYPTION_KEY',
      'OIDC_CLIENT_SECRET',
      'DATABASE_URL',
      'REDIS_URL',
    ] as const)('rejects the published dev default for %s in production', (key) => {
      const env: Record<string, string> = { ...realSecrets };
      delete env[key];
      expect(() => loadConfig(GatewayEnvSchema, env)).toThrow(new RegExp(key));
    });

    it.each([
      ['DATABASE_URL', 'postgres://prod:pw@localhost:5432/tracker'],
      ['DATABASE_URL', 'postgres://prod:pw@127.0.0.1:5432/tracker'],
      ['REDIS_URL', 'redis://:pw@localhost:6379'],
      ['REDIS_URL', 'redis://:pw@127.0.0.1:6379'],
      ['KAFKA_BROKERS', 'localhost:9092'],
      ['KAFKA_BROKERS', 'kafka:29092,127.0.0.1:9092'],
    ])('rejects localhost backend %s="%s" in production', (key, value) => {
      expect(() => loadConfig(GatewayEnvSchema, { ...realSecrets, [key]: value })).toThrow(
        new RegExp(key),
      );
    });

    it('enforces DATABASE_URL and KAFKA_BROKERS production guards on history-writer', () => {
      expect(() => loadConfig(HistoryWriterEnvSchema, { NODE_ENV: 'production' })).toThrow(
        /DATABASE_URL/,
      );
      expect(() =>
        loadConfig(HistoryWriterEnvSchema, {
          NODE_ENV: 'production',
          DATABASE_URL: 'postgres://prod:pw@timescaledb:5432/tracker',
        }),
      ).toThrow(/KAFKA_BROKERS/);
      const ok = loadConfig(HistoryWriterEnvSchema, {
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://prod:pw@timescaledb:5432/tracker',
        KAFKA_BROKERS: 'kafka:29092',
      });
      expect(ok.KAFKA_BROKERS).toEqual(['kafka:29092']);
    });

    it('enforces REDIS_URL and KAFKA_BROKERS production guards on presence-projector', () => {
      expect(() => loadConfig(PresenceProjectorEnvSchema, { NODE_ENV: 'production' })).toThrow(
        /REDIS_URL/,
      );
      expect(() =>
        loadConfig(PresenceProjectorEnvSchema, {
          NODE_ENV: 'production',
          REDIS_URL: 'redis://:pw@redis:6379',
        }),
      ).toThrow(/KAFKA_BROKERS/);
      const ok = loadConfig(PresenceProjectorEnvSchema, {
        NODE_ENV: 'production',
        REDIS_URL: 'redis://:pw@redis:6379',
        KAFKA_BROKERS: 'kafka:29092',
      });
      expect(ok.PRESENCE_USER_TTL_SEC).toBe(35);
    });

    it('rejects OIDC_ALLOW_INSECURE=true in production', () => {
      expect(() =>
        loadConfig(GatewayEnvSchema, { ...realSecrets, OIDC_ALLOW_INSECURE: 'true' }),
      ).toThrow(/OIDC_ALLOW_INSECURE/);
    });

    it('INSTANCE_ID: gateway-1 in development, the hostname in production, or what is set', () => {
      expect(loadConfig(GatewayEnvSchema, {}).INSTANCE_ID).toBe('gateway-1');
      const prod = loadConfig(GatewayEnvSchema, realSecrets).INSTANCE_ID;
      expect(prod).toBe(hostname());
      expect(prod).not.toBe('gateway-1');
      expect(
        loadConfig(GatewayEnvSchema, { ...realSecrets, INSTANCE_ID: 'pod-7' }).INSTANCE_ID,
      ).toBe('pod-7');
    });

    it('rejects a SESSION_SECRET shorter than 32 characters in production', () => {
      expect(() =>
        loadConfig(GatewayEnvSchema, {
          ...realSecrets,
          SESSION_SECRET: 'only-24-characters-long!',
        }),
      ).toThrow(/SESSION_SECRET must be at least 32/);
      // ...but the short one is still fine in development
      expect(loadConfig(GatewayEnvSchema, { SESSION_SECRET: 'short-dev-secret' }).PORT).toBe(3000);
    });

    it.each([
      ['APP_BASE_URL', 'http://tracker.example.com'],
      ['OIDC_ISSUER_URL', 'http://auth.example.com/realms/tracker'],
    ])('requires %s to be https in production', (key, value) => {
      expect(() => loadConfig(GatewayEnvSchema, { ...realSecrets, [key]: value })).toThrow(
        new RegExp(`${key} must be an https URL`),
      );
    });

    it('requires an explicit CORS_ALLOWED_ORIGINS in production (the default has localhost)', () => {
      const env: Record<string, string> = { ...realSecrets };
      delete env['CORS_ALLOWED_ORIGINS'];
      expect(() => loadConfig(GatewayEnvSchema, env)).toThrow(/CORS_ALLOWED_ORIGINS/);
    });

    it.each([
      'http://localhost:5173',
      'https://localhost:5173',
      'http://127.0.0.1:3000',
      'http://tracker.example.com',
      'https://tracker.example.com,http://other.example.com',
      'not-a-url',
    ])('rejects CORS origin list "%s" in production', (list) => {
      expect(() =>
        loadConfig(GatewayEnvSchema, { ...realSecrets, CORS_ALLOWED_ORIGINS: list }),
      ).toThrow(/CORS_ALLOWED_ORIGINS/);
    });

    it('accepts several https origins in production', () => {
      const cfg = loadConfig(GatewayEnvSchema, {
        ...realSecrets,
        CORS_ALLOWED_ORIGINS: 'https://a.example.com, https://b.example.com',
      });
      expect(cfg.CORS_ALLOWED_ORIGINS).toEqual(['https://a.example.com', 'https://b.example.com']);
    });

    it('rejects a SESSION_ENCRYPTION_KEY that is not 64 hex characters', () => {
      expect(() =>
        loadConfig(GatewayEnvSchema, { SESSION_ENCRYPTION_KEY: 'z'.repeat(64) }),
      ).toThrow(/64 hex/);
    });
  });

  it('loads history-writer and presence-projector configs with expected defaults', () => {
    const hw = loadConfig(HistoryWriterEnvSchema, {});
    expect(hw.KAFKA_DB_WRITER_GROUP).toBe('location-db-writer');
    expect(hw.HISTORY_MIN_DISTANCE_M).toBe(10);

    const pp = loadConfig(PresenceProjectorEnvSchema, {});
    expect(pp.KAFKA_PRESENCE_GROUP).toBe('presence-projector');
    expect(pp.LOCATION_STALE_SWEEP_MS).toBe(5_000);
    expect(pp.PRESENCE_USER_TTL_SEC).toBe(35);
  });

  it('[A4] history-writer DB timeouts default well above a normal batch write and are configurable', () => {
    const hw = loadConfig(HistoryWriterEnvSchema, {});
    expect(hw.DB_QUERY_TIMEOUT_MS).toBe(30_000);
    expect(hw.DB_STATEMENT_TIMEOUT_MS).toBe(25_000);
    expect(hw.DB_LOCK_TIMEOUT_MS).toBe(10_000);

    const tuned = loadConfig(HistoryWriterEnvSchema, {
      DB_QUERY_TIMEOUT_MS: '60000',
      DB_STATEMENT_TIMEOUT_MS: '50000',
      DB_LOCK_TIMEOUT_MS: '5000',
    });
    expect(tuned.DB_QUERY_TIMEOUT_MS).toBe(60_000);
    expect(tuned.DB_STATEMENT_TIMEOUT_MS).toBe(50_000);
    expect(tuned.DB_LOCK_TIMEOUT_MS).toBe(5_000);

    // The server-side statement timeout must fire before the client-side query timeout,
    // and a lock wait must give up before the statement does.
    expect(() =>
      loadConfig(HistoryWriterEnvSchema, {
        DB_QUERY_TIMEOUT_MS: '10000',
        DB_STATEMENT_TIMEOUT_MS: '20000',
      }),
    ).toThrow(/DB_STATEMENT_TIMEOUT_MS/);
    expect(() =>
      loadConfig(HistoryWriterEnvSchema, {
        DB_STATEMENT_TIMEOUT_MS: '5000',
        DB_LOCK_TIMEOUT_MS: '8000',
      }),
    ).toThrow(/DB_LOCK_TIMEOUT_MS/);
  });

  it('[A8] gateway HTTP and socket rate limits have defaults and are configurable', () => {
    const cfg = loadConfig(GatewayEnvSchema, {});
    expect(cfg.RATE_LIMIT_AUTH_MAX).toBe(30);
    expect(cfg.RATE_LIMIT_AUTH_WINDOW_MS).toBe(60_000);
    expect(cfg.RATE_LIMIT_HISTORY_MAX).toBe(30);
    expect(cfg.RATE_LIMIT_HISTORY_WINDOW_MS).toBe(60_000);
    expect(cfg.RATE_LIMIT_SOCKET_HANDSHAKE_MAX).toBe(60);
    expect(cfg.RATE_LIMIT_SOCKET_HANDSHAKE_WINDOW_MS).toBe(60_000);

    const tuned = loadConfig(GatewayEnvSchema, {
      RATE_LIMIT_AUTH_MAX: '3',
      RATE_LIMIT_HISTORY_MAX: '5',
      RATE_LIMIT_SOCKET_HANDSHAKE_MAX: '7',
    });
    expect(tuned.RATE_LIMIT_AUTH_MAX).toBe(3);
    expect(tuned.RATE_LIMIT_HISTORY_MAX).toBe(5);
    expect(tuned.RATE_LIMIT_SOCKET_HANDSHAKE_MAX).toBe(7);
  });

  it('[TRUST_PROXY] defaults to false and accepts boolean, hop count, or CIDR/IP list', () => {
    expect(loadConfig(GatewayEnvSchema, {}).TRUST_PROXY).toBe(false);
    expect(loadConfig(GatewayEnvSchema, { TRUST_PROXY: 'true' }).TRUST_PROXY).toBe(true);
    expect(loadConfig(GatewayEnvSchema, { TRUST_PROXY: 'false' }).TRUST_PROXY).toBe(false);
    expect(loadConfig(GatewayEnvSchema, { TRUST_PROXY: '1' }).TRUST_PROXY).toBe(1);
    expect(
      loadConfig(GatewayEnvSchema, { TRUST_PROXY: '127.0.0.1, 10.0.0.0/8' }).TRUST_PROXY,
    ).toEqual(['127.0.0.1', '10.0.0.0/8']);
  });

  it('[#8][#10][#11][#13] configures separate PG pools, Socket.IO Redis adapter, leader lock TTL, stable INSTANCE_ID, and metrics ports', () => {
    const devGw = loadConfig(GatewayEnvSchema, {});
    expect(devGw.GATEWAY_AUTH_PG_POOL_MAX).toBe(5);
    expect(devGw.GATEWAY_HISTORY_PG_POOL_MAX).toBe(10);
    expect(devGw.SOCKET_REDIS_ADAPTER).toBe(false);
    expect(devGw.METRICS_PORT).toBe(9464);

    const prodGw = loadConfig(GatewayEnvSchema, {
      NODE_ENV: 'production',
      INSTANCE_ID: 'gateway-2',
      SESSION_SECRET: 'a-long-random-production-secret-0123456789',
      SESSION_ENCRYPTION_KEY: 'ab'.repeat(32),
      OIDC_CLIENT_SECRET: 'real-client-secret',
      OIDC_ISSUER_URL: 'https://auth.example.com/realms/tracker',
      APP_BASE_URL: 'https://app.example.com',
      CORS_ALLOWED_ORIGINS: 'https://app.example.com',
      DATABASE_URL: 'postgres://prod_user:strong_password@timescaledb:5432/tracker',
      REDIS_URL: 'redis://:strong_password@redis:6379',
      KAFKA_BROKERS: 'kafka:29092',
      GATEWAY_AUTH_PG_POOL_MAX: '4',
      GATEWAY_HISTORY_PG_POOL_MAX: '12',
    });
    expect(prodGw.INSTANCE_ID).toBe('gateway-2');
    expect(prodGw.SOCKET_REDIS_ADAPTER).toBe(true);
    expect(prodGw.GATEWAY_AUTH_PG_POOL_MAX).toBe(4);
    expect(prodGw.GATEWAY_HISTORY_PG_POOL_MAX).toBe(12);

    const hw = loadConfig(HistoryWriterEnvSchema, {});
    expect(hw.METRICS_PORT).toBe(9465);

    const pp = loadConfig(PresenceProjectorEnvSchema, {
      PRESENCE_LEADER_LOCK_TTL_MS: '20000',
    });
    expect(pp.METRICS_PORT).toBe(9466);
    expect(pp.PRESENCE_LEADER_LOCK_TTL_MS).toBe(20_000);
  });
});
