import { newId } from './ids.ts';

export type {
  CognitionProvider, CognitionRequest, CognitionResult, CognitionTool, ModelRequestUsage, PreparedModelRequest, VerifiedModelProfile,
} from './cognition.ts';
export { newId, seededIdSource, useIdSource } from './ids.ts';
export type { IdSource } from './ids.ts';
export { ModelBudgetError, preparedModelRequestSchema, requireModelProfile, RetryableCognitionError } from './cognition.ts';
export * from './memory.ts';
export * from './embedding.ts';
export * from './skill.ts';
export * from './learning.ts';
export * from './memory-events.ts';
export * from './governance.ts';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface LifeEvent<T extends JsonValue = JsonValue> {
  id: string;
  type: string;
  source: string;
  timestamp: number;
  priority: number;
  correlationId?: string;
  causationId?: string;
  payload: T;
  schemaVersion: number;
}

export type SequencedEvent = LifeEvent & { seq: number };

export function newEvent<T extends JsonValue>(
  type: string,
  source: string,
  timestamp: number,
  payload: T,
): LifeEvent<T> {
  return { id: newId(), type, source, timestamp, priority: 0, payload, schemaVersion: 1 };
}

export type Lifecycle = 'INITIALIZING' | 'ACTIVE' | 'IDLE' | 'RESTING' | 'DEGRADED' | 'STOPPED';
export type RunMode = 'running' | 'paused' | 'stopped';
