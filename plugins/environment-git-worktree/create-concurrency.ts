export const DEFAULT_MAX_CONCURRENT_CREATES_PER_HOST = 3;

const DISPOSED_MESSAGE = "The worktree environment provider was disposed.";

interface QueuedCreate {
  signal: AbortSignal;
  onAbort(): void;
  start(): void;
  fail(error: Error): void;
}

interface HostCreateQueue {
  active: number;
  pending: QueuedCreate[];
}

export interface PerHostCreateLimiter {
  run<T>(
    hostId: string,
    signal: AbortSignal,
    task: () => Promise<T>,
  ): Promise<T>;
  dispose(): void;
}

export function createPerHostCreateLimiter(
  maxConcurrentPerHost: number = DEFAULT_MAX_CONCURRENT_CREATES_PER_HOST,
): PerHostCreateLimiter {
  const limit = Math.max(1, Math.floor(maxConcurrentPerHost));
  const queues = new Map<string, HostCreateQueue>();
  let disposed = false;

  function release(hostId: string, queue: HostCreateQueue): void {
    queue.active -= 1;
    if (!disposed) {
      while (queue.active < limit && queue.pending.length > 0) {
        const next = queue.pending.shift();
        if (next === undefined) break;
        if (next.signal.aborted) continue;
        queue.active += 1;
        next.start();
      }
    }
    if (queue.active === 0 && queue.pending.length === 0) {
      queues.delete(hostId);
    }
  }

  return {
    async run<T>(
      hostId: string,
      signal: AbortSignal,
      task: () => Promise<T>,
    ): Promise<T> {
      if (signal.aborted) throw signal.reason;
      if (disposed) throw new Error(DISPOSED_MESSAGE);
      let queue = queues.get(hostId);
      if (queue === undefined) {
        queue = { active: 0, pending: [] };
        queues.set(hostId, queue);
      }
      if (queue.active < limit && queue.pending.length === 0) {
        queue.active += 1;
      } else {
        const hostQueue = queue;
        await new Promise<void>((resolve, reject) => {
          const entry: QueuedCreate = {
            signal,
            onAbort() {
              const index = hostQueue.pending.indexOf(entry);
              if (index >= 0) hostQueue.pending.splice(index, 1);
              if (hostQueue.active === 0 && hostQueue.pending.length === 0) {
                queues.delete(hostId);
              }
              reject(signal.reason);
            },
            start() {
              signal.removeEventListener("abort", entry.onAbort);
              resolve();
            },
            fail(error) {
              signal.removeEventListener("abort", entry.onAbort);
              reject(error);
            },
          };
          signal.addEventListener("abort", entry.onAbort, { once: true });
          hostQueue.pending.push(entry);
        });
      }
      try {
        if (signal.aborted) throw signal.reason;
        if (disposed) throw new Error(DISPOSED_MESSAGE);
        return await task();
      } finally {
        release(hostId, queue);
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      const error = new Error(DISPOSED_MESSAGE);
      for (const [hostId, queue] of queues) {
        const pending = queue.pending.splice(0);
        for (const entry of pending) {
          entry.fail(error);
        }
        if (queue.active === 0) {
          queues.delete(hostId);
        }
      }
    },
  };
}
