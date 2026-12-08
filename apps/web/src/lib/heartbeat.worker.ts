/**
 * Dedicated same-origin timer worker for stationary location heartbeats (Known limit #20).
 *
 * Why a worker: desktop Chromium and Firefox intensively throttle main-thread `setTimeout`
 * calls in hidden tabs (down to ~1 wake-up/minute), which pushes the 15 s stationary
 * heartbeat past the 25 s peer fade and 30 s server stale thresholds even though Socket.IO
 * stays connected. Dedicated Web Workers are not subject to the same page-timer clamping.
 *
 * This worker ONLY keeps time and posts tick messages. All geolocation and Socket.IO
 * transmission stays on the main thread so Rules 1 and 2 remain untouched.
 */

export type WorkerTimerSlot = 'heartbeat' | 'trailing';

export type WorkerInMessage =
  | { type: 'schedule'; kind: WorkerTimerSlot; delayMs: number; token: number }
  | { type: 'cancel'; kind: WorkerTimerSlot | 'all' };

export type WorkerOutMessage = { type: 'tick'; kind: WorkerTimerSlot; token: number };

interface WorkerGlobalLike {
  postMessage: (message: WorkerOutMessage) => void;
  addEventListener: (
    type: 'message',
    listener: (event: MessageEvent<WorkerInMessage>) => void,
  ) => void;
}

const scope = globalThis as unknown as WorkerGlobalLike;
const timers = new Map<WorkerTimerSlot, ReturnType<typeof setTimeout>>();

function clearSlot(kind: WorkerTimerSlot): void {
  const handle = timers.get(kind);
  if (handle !== undefined) {
    clearTimeout(handle);
    timers.delete(kind);
  }
}

scope.addEventListener('message', (event: MessageEvent<WorkerInMessage>) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === 'cancel') {
    if (msg.kind === 'all') {
      clearSlot('heartbeat');
      clearSlot('trailing');
    } else {
      clearSlot(msg.kind);
    }
    return;
  }

  if (msg.type === 'schedule') {
    clearSlot(msg.kind);
    const delay = Math.max(0, msg.delayMs);
    const handle = setTimeout(() => {
      timers.delete(msg.kind);
      scope.postMessage({ type: 'tick', kind: msg.kind, token: msg.token });
    }, delay);
    timers.set(msg.kind, handle);
  }
});
