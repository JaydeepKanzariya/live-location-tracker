import type { WorkerInMessage, WorkerOutMessage, WorkerTimerSlot } from './heartbeat.worker.js';

export type TimerSlot = WorkerTimerSlot;

export interface TimerBackend {
  schedule(slot: TimerSlot, delayMs: number, onTick: () => void): void;
  cancel(slot: TimerSlot): void;
  cancelAll(): void;
  dispose(): void;
  readonly isWorkerActive: boolean;
}

export interface WorkerLike {
  postMessage(message: WorkerInMessage): void;
  terminate(): void;
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<WorkerOutMessage>) => void,
  ): void;
  addEventListener(type: 'error', listener: (event: Event) => void): void;
}

export interface HeartbeatTimerBackendOptions {
  /** Override worker construction in tests; defaults to Vite's same-origin module worker. */
  createWorker?: () => WorkerLike;
}

/**
 * Plain main-thread `setTimeout` backend used as fallback when `Worker` is unavailable
 * or blocked by CSP.
 */
export class MainThreadTimerBackend implements TimerBackend {
  private readonly handles = new Map<TimerSlot, ReturnType<typeof setTimeout>>();

  readonly isWorkerActive = false;

  schedule(slot: TimerSlot, delayMs: number, onTick: () => void): void {
    this.cancel(slot);
    const handle = setTimeout(
      () => {
        this.handles.delete(slot);
        onTick();
      },
      Math.max(0, delayMs),
    );
    this.handles.set(slot, handle);
  }

  cancel(slot: TimerSlot): void {
    const handle = this.handles.get(slot);
    if (handle !== undefined) {
      clearTimeout(handle);
      this.handles.delete(slot);
    }
  }

  cancelAll(): void {
    for (const slot of [...this.handles.keys()]) {
      this.cancel(slot);
    }
  }

  dispose(): void {
    this.cancelAll();
  }
}

interface PendingSlot {
  token: number;
  delayMs: number;
  scheduledAt: number;
  onTick: () => void;
}

function createDefaultModuleWorker(): WorkerLike {
  if (typeof Worker === 'undefined') {
    throw new Error('Web Worker API is not available in this environment');
  }
  return new Worker(new URL('./heartbeat.worker.ts', import.meta.url), {
    type: 'module',
  }) as unknown as WorkerLike;
}

/**
 * Worker-backed timer with lazy initialization and automatic fallback to main-thread
 * timers if `Worker` is unavailable, throws on creation (e.g. CSP), or errors at runtime.
 *
 * Lazily spawns the worker on the first `schedule()` call so zero workers exist while
 * signed out or idle, and terminates the worker immediately on `dispose()`.
 */
export class WorkerTimerBackend implements TimerBackend {
  private readonly createWorker: () => WorkerLike;
  private readonly fallback = new MainThreadTimerBackend();
  private readonly pending = new Map<TimerSlot, PendingSlot>();
  private worker: WorkerLike | null = null;
  private workerFailed = false;
  private nextToken = 0;

  constructor(options: HeartbeatTimerBackendOptions = {}) {
    this.createWorker = options.createWorker ?? createDefaultModuleWorker;
  }

  get isWorkerActive(): boolean {
    return this.worker !== null && !this.workerFailed;
  }

  schedule(slot: TimerSlot, delayMs: number, onTick: () => void): void {
    const safeDelay = Math.max(0, delayMs);
    if (this.workerFailed) {
      this.fallback.schedule(slot, safeDelay, onTick);
      return;
    }

    const worker = this.ensureWorker();
    if (!worker) {
      this.fallback.schedule(slot, safeDelay, onTick);
      return;
    }

    this.nextToken += 1;
    const token = this.nextToken;
    this.pending.set(slot, {
      token,
      delayMs: safeDelay,
      scheduledAt: Date.now(),
      onTick,
    });

    try {
      worker.postMessage({ type: 'schedule', kind: slot, delayMs: safeDelay, token });
    } catch {
      this.failOverToFallback();
    }
  }

  cancel(slot: TimerSlot): void {
    this.pending.delete(slot);
    this.fallback.cancel(slot);
    if (this.worker && !this.workerFailed) {
      try {
        this.worker.postMessage({ type: 'cancel', kind: slot });
      } catch {
        this.failOverToFallback();
      }
    }
  }

  cancelAll(): void {
    this.pending.clear();
    this.fallback.cancelAll();
    if (this.worker && !this.workerFailed) {
      try {
        this.worker.postMessage({ type: 'cancel', kind: 'all' });
      } catch {
        this.failOverToFallback();
      }
    }
  }

  dispose(): void {
    this.pending.clear();
    this.fallback.dispose();
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // Ignore termination errors during teardown
      }
      this.worker = null;
    }
  }

  private ensureWorker(): WorkerLike | null {
    if (this.workerFailed) return null;
    if (this.worker) return this.worker;

    try {
      const worker = this.createWorker();
      worker.addEventListener('message', (event) => {
        const msg = event.data;
        if (!msg || msg.type !== 'tick') return;
        const entry = this.pending.get(msg.kind);
        if (!entry || entry.token !== msg.token) return;
        this.pending.delete(msg.kind);
        entry.onTick();
      });
      worker.addEventListener('error', () => {
        this.failOverToFallback();
      });
      this.worker = worker;
      return worker;
    } catch {
      this.workerFailed = true;
      return null;
    }
  }

  private failOverToFallback(): void {
    this.workerFailed = true;
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // Ignore cleanup errors
      }
      this.worker = null;
    }
    const now = Date.now();
    for (const [slot, entry] of [...this.pending.entries()]) {
      this.pending.delete(slot);
      const remaining = Math.max(0, entry.delayMs - (now - entry.scheduledAt));
      this.fallback.schedule(slot, remaining, entry.onTick);
    }
  }
}

export function createHeartbeatTimerBackend(options?: HeartbeatTimerBackendOptions): TimerBackend {
  return new WorkerTimerBackend(options);
}
