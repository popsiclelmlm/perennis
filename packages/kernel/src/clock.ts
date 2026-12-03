import { setTimeout } from 'node:timers/promises';

export interface Clock {
  now(): number;
  sleep(milliseconds: number, signal?: AbortSignal): Promise<void>;
}

export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }

  sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
    return setTimeout(milliseconds, undefined, { signal });
  }
}

interface Sleeper {
  deadline: number;
  wake(): void;
}

export class VirtualClock implements Clock {
  private time: number;
  private readonly sleepers = new Set<Sleeper>();

  constructor(initialTime = 0) {
    this.time = initialTime;
  }

  now(): number {
    return this.time;
  }

  sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      if (milliseconds <= 0) {
        resolve();
        return;
      }
      const abort = () => {
        this.sleepers.delete(sleeper);
        reject(signal?.reason);
      };
      const sleeper: Sleeper = {
        deadline: this.time + milliseconds,
        wake: () => {
          this.sleepers.delete(sleeper);
          signal?.removeEventListener('abort', abort);
          resolve();
        },
      };
      this.sleepers.add(sleeper);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  /** 最早到期的等待时刻；没有等待者时为 undefined。实验驱动器据此跳到下一个事件 */
  nextDeadline(): number | undefined {
    let next: number | undefined;
    for (const sleeper of this.sleepers) if (next === undefined || sleeper.deadline < next) next = sleeper.deadline;
    return next;
  }

  advance(milliseconds: number): void {
    if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) throw new RangeError('Invalid clock advance');
    this.time += milliseconds;
    const due = [...this.sleepers].filter((sleeper) => sleeper.deadline <= this.time);
    due.sort((left, right) => left.deadline - right.deadline);
    for (const sleeper of due) sleeper.wake();
  }
}
