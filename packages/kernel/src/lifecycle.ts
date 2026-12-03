import { newEvent, newId } from '@perennis/protocol';
import type { JsonValue, Lifecycle, RunMode } from '@perennis/protocol';
import { hasLiveSession } from '@perennis/storage';
import type { RuntimeState, Storage } from '@perennis/storage';
import type { Clock } from './clock.ts';

type Control = 'pause' | 'resume' | 'stop';

interface LocalObservation {
  sensorId: string;
  type: string;
  data: JsonValue;
}

function snapshot(state: RuntimeState, now: number) {
  return {
    id: state.identity_id,
    createdAt: state.created_at,
    lifecycle: state.lifecycle,
    mode: state.mode,
    version: state.state_version,
    runtimeOnline: hasLiveSession(state, now),
    lastHeartbeatAt: state.heartbeat_at,
    dailyBudget: state.daily_budget,
  };
}

export class LifeKernel {
  private readonly storage: Storage;
  private readonly clock: Clock;
  private readonly sessionLeaseMs: number;

  /** sessionLeaseMs：运行租约时长。实验在虚拟时钟下放大心跳间隔时，需要同步放大租约 */
  constructor(storage: Storage, clock: Clock, { sessionLeaseMs = 5_000 } = {}) {
    if (!Number.isSafeInteger(sessionLeaseMs) || sessionLeaseMs < 1) throw new RangeError('Invalid session lease');
    this.storage = storage;
    this.clock = clock;
    this.sessionLeaseMs = sessionLeaseMs;
  }

  initialize(id: string, dailyBudget = 0) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw new Error('Invalid identity ID');
    if (!Number.isSafeInteger(dailyBudget) || dailyBudget < 0) throw new RangeError('Invalid daily budget');
    return this.storage.transaction(() => {
      if (this.storage.readRuntime()) throw new Error('Runtime is already initialized');
      const now = this.clock.now();
      this.storage.db.prepare(`
        INSERT INTO runtime_state (singleton, identity_id, created_at, lifecycle, mode, state_version, daily_budget)
        VALUES (1, ?, ?, 'INITIALIZING', 'running', 1, ?)
      `).run(id, now, dailyBudget);
      return this.transition('life.initialized', now, { id });
    });
  }

  status() {
    return snapshot(this.state(), this.clock.now());
  }

  /**
   * 操作员调整每日预算，立即生效（预算检查每次都读库）。
   * 不改 state_version：版本变化会让在途唤醒失效，而调预算不该打断正在进行的一轮。
   */
  setDailyBudget(units: number, source = 'operator') {
    if (!Number.isSafeInteger(units) || units < 0) throw new RangeError('Invalid daily budget');
    return this.storage.transaction(() => {
      const state = this.state();
      const now = this.clock.now();
      if (state.daily_budget === units) return snapshot(state, now);
      this.storage.db.prepare('UPDATE runtime_state SET daily_budget = ? WHERE singleton = 1').run(units);
      this.storage.append(newEvent('life.budget_changed', source, now, { from: state.daily_budget, to: units }));
      return snapshot(this.state(), now);
    });
  }

  claim({ restartStopped = false, active = false } = {}): string {
    return this.storage.transaction(() => {
      const state = this.state();
      const now = this.clock.now();
      if (hasLiveSession(state, now)) throw new Error('A runtime process already owns this database');
      if (state.mode === 'stopped' && !restartStopped) {
        throw new Error('Runtime was stopped. Use perennis start --restart-stopped to start it again.');
      }
      const sessionId = newId();
      const mode = state.mode === 'paused' ? 'paused' : 'running';
      let lifecycle: Lifecycle = active ? 'ACTIVE' : 'IDLE';
      if (mode === 'paused') lifecycle = 'RESTING';
      this.storage.db.prepare(`
        UPDATE runtime_state SET session_id = ?, heartbeat_at = ?, session_expires_at = ?,
          mode = ?, lifecycle = ?, state_version = state_version + 1 WHERE singleton = 1
      `).run(sessionId, now, now + this.sessionLeaseMs, mode, lifecycle);
      const recovered = state.session_id !== null || state.lifecycle === 'DEGRADED';
      this.transition(recovered ? 'life.recovered' : 'life.started', now, { previousLifecycle: state.lifecycle });
      return sessionId;
    });
  }

  heartbeat(sessionId: string): boolean {
    return this.storage.transaction(() => {
      const now = this.clock.now();
      const change = this.storage.db.prepare(`
        UPDATE runtime_state SET heartbeat_at = ?, session_expires_at = ?
        WHERE singleton = 1 AND session_id = ? AND session_expires_at > ?
      `).run(now, now + this.sessionLeaseMs, sessionId, now);
      return change.changes === 1;
    });
  }

  setActivity(sessionId: string, active: boolean, expectedVersion?: number): number | undefined {
    return this.storage.transaction(() => {
      const state = this.state();
      const now = this.clock.now();
      if (state.session_id !== sessionId || !hasLiveSession(state, now) || state.mode !== 'running' ||
          (state.lifecycle !== 'IDLE' && state.lifecycle !== 'ACTIVE') ||
          (expectedVersion !== undefined && state.state_version !== expectedVersion)) return undefined;
      const lifecycle = active ? 'ACTIVE' : 'IDLE';
      if (state.lifecycle !== lifecycle) {
        this.storage.db.prepare(`
          UPDATE runtime_state SET lifecycle = ?, state_version = state_version + 1 WHERE singleton = 1
        `).run(lifecycle);
        this.transition(active ? 'life.wake' : 'life.idle', now, { previousLifecycle: state.lifecycle });
        return state.state_version + 1;
      }
      return state.state_version;
    });
  }

  release(sessionId: string): void {
    this.storage.transaction(() => {
      const change = this.storage.db.prepare(`
        UPDATE runtime_state SET session_id = NULL, session_expires_at = NULL, state_version = state_version + 1,
          lifecycle = CASE WHEN lifecycle = 'ACTIVE' THEN 'IDLE' ELSE lifecycle END
        WHERE singleton = 1 AND session_id = ?
      `).run(sessionId);
      if (change.changes === 1) this.transition('life.session_released', this.clock.now(), {});
    });
  }

  control(action: Control, sessionId?: string) {
    return this.storage.transaction(() => {
      const state = this.state();
      const now = this.clock.now();
      if (sessionId !== undefined && state.session_id !== sessionId) return snapshot(state, now);
      const mode = { pause: 'paused', resume: 'running', stop: 'stopped' }[action] as RunMode;
      if (state.mode === mode) return snapshot(state, now);
      if (state.mode === 'stopped') throw new Error('Starting a stopped runtime requires perennis start --restart-stopped');

      let lifecycle: Lifecycle = 'STOPPED';
      if (action === 'pause') lifecycle = 'RESTING';
      if (action === 'resume') lifecycle = hasLiveSession(state, now) ? 'IDLE' : 'INITIALIZING';
      this.storage.db.prepare(`
        UPDATE runtime_state SET mode = ?, lifecycle = ?, state_version = state_version + 1,
          session_id = ?, session_expires_at = ? WHERE singleton = 1
      `).run(mode, lifecycle, action === 'stop' ? null : state.session_id,
        action === 'stop' ? null : state.session_expires_at);
      if (action !== 'resume' && state.session_id !== null) this.storage.cancelCognitionAttempts(state.session_id);
      const eventType = { pause: 'life.paused', resume: 'life.resumed', stop: 'life.shutdown' }[action];
      return this.transition(eventType, now, { previousLifecycle: state.lifecycle });
    });
  }

  recordObservations(sessionId: string, observations: readonly LocalObservation[]): void {
    this.storage.transaction(() => {
      const state = this.state();
      const now = this.clock.now();
      if (!hasLiveSession(state, now) || state.session_id !== sessionId || state.mode !== 'running') return;
      for (const observation of observations) {
        this.storage.append(newEvent('perception.observed', observation.sensorId, now, {
          sensorId: observation.sensorId,
          type: observation.type,
          data: observation.data,
        }));
      }
    });
  }

  checkpoint(sessionId: string): void {
    this.storage.transaction(() => {
      const state = this.state();
      const now = this.clock.now();
      if (state.session_id === sessionId && hasLiveSession(state, now)) this.writeCheckpoint(state, now);
    });
  }

  recordFailure(sessionId: string, error: unknown): void {
    this.storage.transaction(() => {
      const state = this.state();
      if (state.session_id !== sessionId) return;
      this.storage.db.exec(`
        UPDATE runtime_state SET lifecycle = 'DEGRADED', state_version = state_version + 1,
          session_id = NULL, session_expires_at = NULL WHERE singleton = 1
      `);
      this.transition('life.degraded', this.clock.now(), { error: error instanceof Error ? error.name : 'Error' });
    });
  }

  private state(): RuntimeState {
    const state = this.storage.readRuntime();
    if (!state) throw new Error('Runtime is not initialized. Run perennis init first.');
    return state;
  }

  private transition(type: string, now: number, detail: Record<string, JsonValue>) {
    const state = this.state();
    this.storage.append(newEvent(type, 'kernel', now, { ...snapshot(state, now), ...detail }));
    this.writeCheckpoint(state, now);
    return snapshot(state, now);
  }

  private writeCheckpoint(state: RuntimeState, now: number): void {
    const summary = snapshot(state, now);
    const sequence = this.storage.append(newEvent('life.checkpoint', 'kernel', now, {
      version: summary.version,
      lifecycle: summary.lifecycle,
    }));
    this.storage.db.prepare(`
      INSERT INTO checkpoints (event_seq, state_version, created_at, state) VALUES (?, ?, ?, ?)
    `).run(sequence, summary.version, now, JSON.stringify(summary));
  }
}
