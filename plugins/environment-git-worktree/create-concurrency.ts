export const DEFAULT_MAX_CONCURRENT_CREATES_PER_HOST = 3;

interface QueuedCreate {
  signal: AbortSignal;
  onAbort(): void;
  start(): void;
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
}

export function createPerHostCreateLimiter(
  maxConcurrentPerHost: number = DEFAULT_MAX_CONCURRENT_CREATES_PER_HOST,
): PerHostCreateLimiter {
  const limit = Math.max(1, Math.floor(maxConcurrentPerHost));
  const queues = new Map<string, HostCreateQueue>();

  function release(hostId: string, queue: HostCreateQueue): void {
    queue.active -= 1;
    while (queue.active < limit && queue.pending.length > 0) {
      const next = queue.pending.shift();
      if (next === undefined) break;
      if (next.signal.aborted) continue;
      queue.active += 1;
      next.start();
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
          };
          signal.addEventListener("abort", entry.onAbort, { once: true });
          hostQueue.pending.push(entry);
        });
      }
      try {
        if (signal.aborted) throw signal.reason;
        return await task();
      } finally {
        release(hostId, queue);
      }
    },
  };
}
