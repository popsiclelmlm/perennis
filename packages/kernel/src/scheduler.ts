import type { Clock } from './clock.ts';

interface Job {
  id: string;
  intervalMs: number;
  timeoutMs: number;
  run(signal: AbortSignal): void | Promise<void>;
}

export class Scheduler {
  private readonly clock: Clock;
  private readonly jobs = new Map<string, { job: Job; cancellation: AbortController }>();
  private running = false;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  every(job: Job): () => void {
    if (this.running) throw new Error('Register jobs before starting the scheduler');
    if (this.jobs.has(job.id)) throw new Error(`Job ${job.id} is already registered`);
    if (this.jobs.size >= 32) throw new Error('Scheduler job limit reached');
    for (const value of [job.intervalMs, job.timeoutMs]) {
      if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
        throw new RangeError('Job interval and timeout must be valid timer durations');
      }
    }
    const cancellation = new AbortController();
    this.jobs.set(job.id, { job, cancellation });
    return () => {
      cancellation.abort();
      if (this.jobs.get(job.id)?.cancellation === cancellation) this.jobs.delete(job.id);
    };
  }

  async run(signal: AbortSignal): Promise<void> {
    if (this.running) throw new Error('Scheduler is already running');
    this.running = true;
    const stopping = new AbortController();
    const jobs = [...this.jobs.values()].map(({ job, cancellation }) =>
      this.runJob(job, AbortSignal.any([signal, stopping.signal, cancellation.signal])),
    );
    try {
      await Promise.all(jobs);
    } finally {
      stopping.abort();
      await Promise.allSettled(jobs);
      this.running = false;
    }
  }

  private async runJob(job: Job, signal: AbortSignal): Promise<void> {
    let due = this.clock.now() + job.intervalMs;
    try {
      while (!signal.aborted) {
        await this.clock.sleep(Math.max(0, due - this.clock.now()), signal);
        signal.throwIfAborted();
        await this.invoke(job, signal);

        // Skip missed intervals. Each recurring job can have only one in-flight run.
        const missed = Math.max(0, Math.floor((this.clock.now() - due) / job.intervalMs));
        due += (missed + 1) * job.intervalMs;
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }

  private async invoke(job: Job, signal: AbortSignal): Promise<void> {
    const run = new AbortController();
    const timer = new AbortController();
    const taskSignal = AbortSignal.any([signal, run.signal]);
    const timerSignal = AbortSignal.any([signal, timer.signal]);
    const timeout = this.clock.sleep(job.timeoutMs, timerSignal).then(() => {
      const error = new Error(`Job ${job.id} timed out after ${job.timeoutMs} ms`);
      run.abort(error);
      throw error;
    });
    try {
      await Promise.race([
        timeout,
        Promise.resolve().then(() => {
          taskSignal.throwIfAborted();
          return job.run(taskSignal);
        }),
      ]);
    } finally {
      timer.abort();
    }
  }
}
