import { memoryCatalogMigration } from './memory-schema.ts';
import { persistenceMigration } from './persistence-schema.ts';
import { retrievalMigration } from './retrieval-schema.ts';
import { hybridMigration } from './hybrid-schema.ts';
import { skillMigration } from './skill-schema.ts';
import { learningMigration } from './learning-schema.ts';
import { balanceMigration } from './balance-schema.ts';

export const migrations = [
  `
  CREATE TABLE runtime_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    identity_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    lifecycle TEXT NOT NULL CHECK (lifecycle IN ('INITIALIZING','ACTIVE','IDLE','RESTING','DEGRADED','STOPPED')),
    mode TEXT NOT NULL CHECK (mode IN ('running','paused','stopped')),
    state_version INTEGER NOT NULL CHECK (state_version >= 1),
    session_id TEXT,
    heartbeat_at INTEGER,
    session_expires_at INTEGER,
    daily_budget INTEGER NOT NULL CHECK (daily_budget >= 0),
    CHECK ((session_id IS NULL) = (session_expires_at IS NULL))
  ) STRICT;

  CREATE TABLE events (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL,
    source TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    priority INTEGER NOT NULL,
    correlation_id TEXT,
    causation_id TEXT,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1)
  ) STRICT;

  CREATE TABLE event_offsets (
    consumer_id TEXT PRIMARY KEY,
    last_seq INTEGER NOT NULL REFERENCES events(seq)
  ) STRICT;

  CREATE TABLE event_failures (
    consumer_id TEXT NOT NULL,
    event_seq INTEGER NOT NULL REFERENCES events(seq),
    attempts INTEGER NOT NULL CHECK (attempts >= 1),
    error TEXT NOT NULL,
    dead_letter INTEGER NOT NULL CHECK (dead_letter IN (0, 1)),
    PRIMARY KEY (consumer_id, event_seq)
  ) STRICT;

  CREATE TABLE checkpoints (
    event_seq INTEGER PRIMARY KEY REFERENCES events(seq),
    state_version INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (json_valid(state))
  ) STRICT;

  CREATE TABLE resource_leases (
    id TEXT PRIMARY KEY,
    period TEXT NOT NULL,
    capability TEXT NOT NULL,
    reserved INTEGER NOT NULL CHECK (reserved > 0),
    actual INTEGER CHECK (actual BETWEEN 0 AND reserved)
  ) STRICT;

  CREATE INDEX resource_leases_period ON resource_leases(period);
  CREATE UNIQUE INDEX resource_leases_one_pending ON resource_leases((1)) WHERE actual IS NULL;
  `,
  `
  CREATE TABLE cognition_work (
    observation_seq INTEGER PRIMARY KEY REFERENCES events(seq),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','completed','skipped','failed')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    available_at INTEGER NOT NULL
  ) STRICT;

  CREATE INDEX cognition_work_pending ON cognition_work(available_at, observation_seq) WHERE status = 'pending';

  CREATE TABLE goals (
    id TEXT PRIMARY KEY,
    observation_seq INTEGER NOT NULL UNIQUE REFERENCES cognition_work(observation_seq),
    title TEXT NOT NULL,
    rationale TEXT NOT NULL,
    capability TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('accepted','completed','failed')),
    created_at INTEGER NOT NULL,
    evidence_event_id TEXT REFERENCES events(id),
    CHECK ((status = 'completed') = (evidence_event_id IS NOT NULL))
  ) STRICT;
  `,
  `
  CREATE TABLE file_sensor_state (
    workspace_id TEXT NOT NULL,
    path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    PRIMARY KEY (workspace_id, path)
  ) STRICT;
  `,
  `
  ALTER TABLE cognition_work ADD COLUMN attempt_session_id TEXT;
  ALTER TABLE cognition_work ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0);
  ALTER TABLE cognition_work ADD COLUMN last_error TEXT;

  CREATE UNIQUE INDEX action_completed_once_per_goal ON events(json_extract(payload, '$.goalId'))
    WHERE type = 'action.completed' AND json_type(payload, '$.goalId') = 'text';
  `,
  `
  -- 每次已返回响应的模型请求一行；金额不在写入时固化，由 usage 命令按价格表计算
  CREATE TABLE usage_ledger (
    id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    correlation_id TEXT,
    model TEXT NOT NULL,
    request_index INTEGER NOT NULL CHECK (request_index >= 0),
    input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
    output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
    cache_read_tokens INTEGER NOT NULL CHECK (cache_read_tokens >= 0)
  ) STRICT;

  CREATE INDEX usage_ledger_at ON usage_ledger(at);
  `,
  `
  -- 信息源正文快照，按内容 SHA-256 去重；观察事件只携带哈希
  CREATE TABLE source_snapshots (
    sha256 TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    url TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    content TEXT NOT NULL
  ) STRICT;

  -- 每次认知唤醒一行；一次唤醒可以处理多条观察
  CREATE TABLE wakes (
    id TEXT PRIMARY KEY,
    policy TEXT NOT NULL,
    reason TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    status TEXT NOT NULL CHECK (status IN ('running','completed','failed','interrupted'))
  ) STRICT;

  CREATE TABLE wake_items (
    wake_id TEXT NOT NULL REFERENCES wakes(id),
    observation_seq INTEGER NOT NULL REFERENCES cognition_work(observation_seq),
    PRIMARY KEY (wake_id, observation_seq)
  ) STRICT;
  `,
  `
  -- 目标作用的对象（例如笔记路径）与去重键：同一对象同一时间只能有一个进行中的目标
  ALTER TABLE goals ADD COLUMN target TEXT;
  ALTER TABLE goals ADD COLUMN dedupe_key TEXT;
  CREATE UNIQUE INDEX goals_active_dedupe ON goals(dedupe_key) WHERE status = 'accepted' AND dedupe_key IS NOT NULL;
  `,
  `
  -- 信息源条目去重：每个订阅源记录已见过的 guid / 链接
  CREATE TABLE feed_items_seen (
    feed_id TEXT NOT NULL,
    item_key TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL,
    PRIMARY KEY (feed_id, item_key)
  ) STRICT;
  `,
  `
  -- 注意力门对每条观察的打分与决定
  CREATE TABLE attention_items (
    observation_seq INTEGER PRIMARY KEY REFERENCES events(seq),
    features TEXT NOT NULL CHECK (json_valid(features)),
    score REAL NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('queued','dropped')),
    decided_at INTEGER NOT NULL
  ) STRICT;

  -- 目标失败后的冷却，以及同类失败连续出现时的熔断
  CREATE TABLE goal_cooldowns (
    dedupe_key TEXT PRIMARY KEY,
    until INTEGER NOT NULL,
    reason TEXT NOT NULL
  ) STRICT;

  CREATE TABLE circuit_breakers (
    capability TEXT PRIMARY KEY,
    signature TEXT NOT NULL,
    until INTEGER NOT NULL
  ) STRICT;
  `,
  memoryCatalogMigration,
  persistenceMigration,
  retrievalMigration,
  hybridMigration,
  skillMigration,
  learningMigration,
  balanceMigration,
];
