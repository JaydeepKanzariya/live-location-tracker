import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, type WriteStream } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const LOG_DIR = path.join(REPO_ROOT, 'apps/web/test-results/e2e-logs');

interface ManagedProcess {
  label: string;
  child: ChildProcess;
  logStream: WriteStream;
  logPath: string;
}

/**
 * Fails fast if a TCP port is already bound on localhost (IPv4 or IPv6) so e2e tests
 * never silently talk to a stale dev server or hang waiting on a conflicting bind.
 */
async function assertPortFree(port: number, label: string): Promise<void> {
  const probe = (host: string) =>
    new Promise<boolean>((resolve) => {
      const sock = net.createConnection({ port, host });
      sock.once('connect', () => {
        sock.destroy();
        resolve(true); // port is occupied
      });
      sock.once('error', () => {
        sock.destroy();
        resolve(false); // connection refused -> free on this address
      });
    });

  const [inUseV4, inUseV6] = await Promise.all([probe('127.0.0.1'), probe('::1')]);
  if (inUseV4 || inUseV6) {
    throw new Error(
      `Port ${port} (${label}) is already in use. Stop any running dev server or gateway on :${port} before running test:e2e.`,
    );
  }
}

async function waitForHttpOk(
  url: string,
  label: string,
  earlyExitPromise: Promise<never>,
  timeoutMs = 60_000,
): Promise<void> {
  const poll = (async () => {
    const deadline = Date.now() + timeoutMs;
    let lastErr = '';
    while (Date.now() < deadline) {
      try {
        const res = await fetch(url);
        if (res.ok) return;
        lastErr = `HTTP ${res.status}`;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error(`Timed out waiting for ${label} at ${url} (${lastErr})`);
  })();

  await Promise.race([poll, earlyExitPromise]);
}

function startProc(
  cmd: string,
  args: string[],
  opts: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    label: string;
    onEarlyExit: (err: Error) => void;
  },
): ManagedProcess {
  mkdirSync(LOG_DIR, { recursive: true });
  const logPath = path.join(LOG_DIR, `${opts.label}.log`);
  const logStream = createWriteStream(logPath, { flags: 'w' });

  const child = spawn(cmd, args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // Always drain both stdout and stderr to a per-process log file so full OS pipe buffers
  // can never stall the gateway, consumers, or Vite dev server.
  child.stdout?.pipe(logStream, { end: false });
  child.stderr?.pipe(logStream, { end: false });

  child.once('exit', (code, signal) => {
    opts.onEarlyExit(
      new Error(
        `Child process "${opts.label}" exited prematurely during startup (code=${code ?? 'null'}, signal=${signal ?? 'null'}). See ${logPath}`,
      ),
    );
  });

  child.once('error', (err) => {
    opts.onEarlyExit(
      new Error(`Child process "${opts.label}" failed to spawn: ${err.message}. See ${logPath}`),
    );
  });

  return { label: opts.label, child, logStream, logPath };
}

function killTree(proc: ManagedProcess): void {
  const { child, logStream } = proc;
  try {
    if (child.pid && child.exitCode === null) {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/f', '/t'], { stdio: 'ignore' });
      } else {
        child.kill('SIGTERM');
      }
    }
  } catch {
    // process may already have exited
  }
  logStream.end();
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const gatewayEntry = path.join(REPO_ROOT, 'apps/gateway/dist/index.js');
  const projectorEntry = path.join(REPO_ROOT, 'apps/presence-projector/dist/index.js');
  const historyEntry = path.join(REPO_ROOT, 'apps/history-writer/dist/index.js');

  for (const entry of [gatewayEntry, projectorEntry, historyEntry]) {
    if (!existsSync(entry)) {
      throw new Error(
        `Missing build output ${entry}. Run "npm run v1:build" before "npm run test:e2e".`,
      );
    }
  }

  // Fail fast if :3000 or :5173 is already occupied
  await Promise.all([assertPortFree(3000, 'gateway'), assertPortFree(5173, 'Vite dev server')]);

  let rejectEarlyExit!: (err: Error) => void;
  let startupComplete = false;
  const earlyExitPromise = new Promise<never>((_resolve, reject) => {
    rejectEarlyExit = (err) => {
      if (!startupComplete) reject(err);
    };
  });
  // Prevent unhandled rejection if a child exits during teardown
  earlyExitPromise.catch(() => undefined);

  // Verify compose infrastructure (Keycloak) is already up
  await waitForHttpOk(
    'http://localhost:8080/realms/tracker/.well-known/openid-configuration',
    'Keycloak OIDC discovery (run "npm run v1:infra:up" first)',
    earlyExitPromise,
    45_000,
  );

  const sharedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'development',
    PORT: '3000',
    APP_BASE_URL: 'http://localhost:5173',
    CORS_ALLOWED_ORIGINS: 'http://localhost:5173,http://localhost:3000',
    OIDC_ISSUER_URL: 'http://localhost:8080/realms/tracker',
    OIDC_CLIENT_ID: 'location-tracker',
    OIDC_CLIENT_SECRET: 'location-tracker-secret',
    OIDC_ALLOW_INSECURE: 'true',
    KAFKA_BROKERS: process.env['KAFKA_BROKERS'] ?? 'localhost:9092',
    KAFKA_DRIVER: process.env['KAFKA_DRIVER'] ?? 'confluent',
    REDIS_URL: process.env['REDIS_URL'] ?? 'redis://localhost:6379',
    DATABASE_URL:
      process.env['DATABASE_URL'] ?? 'postgres://tracker:tracker@localhost:5432/tracker',
    // Raised ONLY in the e2e harness env so `--repeat-each=3` never trips auth/handshake rate limits.
    // Production & dev defaults in @llt/config and .env.example remain unchanged.
    RATE_LIMIT_AUTH_MAX: '300',
    RATE_LIMIT_HISTORY_MAX: '300',
    RATE_LIMIT_SOCKET_HANDSHAKE_MAX: '300',
    INSTANCE_ID: 'e2e-gateway',
    LOG_LEVEL: 'warn',
  };

  const processes: ManagedProcess[] = [];

  try {
    processes.push(
      startProc(process.execPath, [gatewayEntry], {
        cwd: path.join(REPO_ROOT, 'apps/gateway'),
        env: sharedEnv,
        label: 'gateway',
        onEarlyExit: rejectEarlyExit,
      }),
    );
    processes.push(
      startProc(process.execPath, [projectorEntry], {
        cwd: path.join(REPO_ROOT, 'apps/presence-projector'),
        env: sharedEnv,
        label: 'presence-projector',
        onEarlyExit: rejectEarlyExit,
      }),
    );
    processes.push(
      startProc(process.execPath, [historyEntry], {
        cwd: path.join(REPO_ROOT, 'apps/history-writer'),
        env: sharedEnv,
        label: 'history-writer',
        onEarlyExit: rejectEarlyExit,
      }),
    );

    await waitForHttpOk(
      'http://localhost:3000/readyz',
      'gateway /readyz',
      earlyExitPromise,
      60_000,
    );

    const viteBin = path.join(REPO_ROOT, 'node_modules/vite/bin/vite.js');
    processes.push(
      startProc(process.execPath, [viteBin, '--port', '5173', '--strictPort'], {
        cwd: path.join(REPO_ROOT, 'apps/web'),
        env: { ...sharedEnv, VITE_GATEWAY_URL: 'http://localhost:3000' },
        label: 'vite',
        onEarlyExit: rejectEarlyExit,
      }),
    );

    await waitForHttpOk('http://localhost:5173/', 'Vite dev server', earlyExitPromise, 30_000);
    startupComplete = true;
  } catch (err) {
    startupComplete = true;
    processes.forEach(killTree);
    throw err;
  }

  return async () => {
    startupComplete = true;
    processes.forEach(killTree);
    await new Promise((r) => setTimeout(r, 800));
  };
}
