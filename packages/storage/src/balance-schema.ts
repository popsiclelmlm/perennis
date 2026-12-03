/**
 * 账户余额：账户、余额种类（含单位）、只追加的余额快照与低余额阈值。
 * 金额一律存规范化的十进制字符串，不用浮点。
 */
export const balanceMigration = `
  CREATE TABLE balance_accounts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('model_gateway','api_provider','cloud','other')),
    note TEXT,
    -- 该账户对应的模型 ID（JSON 数组）；spend 用它过滤 usage_ledger，为空时统计全部模型
    models TEXT CHECK (models IS NULL OR json_valid(models)),
    created_at INTEGER NOT NULL
  ) STRICT;

  -- 余额种类与单位；种类可扩展，首次使用新种类时必须给出单位
  CREATE TABLE balance_kinds (
    kind TEXT PRIMARY KEY,
    unit TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;
  INSERT INTO balance_kinds (kind, unit, created_at) VALUES
    ('usd', 'USD', 0), ('cny', 'CNY', 0), ('credits', 'credit', 0), ('tokens', 'token', 0),
    ('requests', 'request', 0), ('quota_pct', 'percent', 0);

  -- observation 是观测到的余额；adjustment 是充值、退款等非消耗变动，amount 为带符号的变化量
  CREATE TABLE balance_snapshots (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    account_id TEXT NOT NULL REFERENCES balance_accounts(id),
    kind TEXT NOT NULL REFERENCES balance_kinds(kind),
    unit TEXT NOT NULL,
    amount TEXT NOT NULL,
    entry TEXT NOT NULL CHECK (entry IN ('observation','adjustment')),
    reason TEXT CHECK ((entry = 'adjustment') = (reason IS NOT NULL)),
    source TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    recorded_at INTEGER NOT NULL,
    note TEXT,
    raw_sha256 TEXT,
    raw_summary TEXT CHECK (raw_summary IS NULL OR json_valid(raw_summary)),
    event_id TEXT NOT NULL UNIQUE REFERENCES events(id)
  ) STRICT;
  CREATE INDEX balance_snapshots_series ON balance_snapshots(account_id, kind, entry, observed_at, seq);
  CREATE TRIGGER balance_snapshots_append_only_update BEFORE UPDATE ON balance_snapshots
    BEGIN SELECT RAISE(ABORT, 'balance snapshots are append-only'); END;
  CREATE TRIGGER balance_snapshots_append_only_delete BEFORE DELETE ON balance_snapshots
    BEGIN SELECT RAISE(ABORT, 'balance snapshots are append-only'); END;

  -- 低余额阈值：观测值低于 below 时发 balance.low；只提示，不停止任何东西
  CREATE TABLE balance_thresholds (
    account_id TEXT NOT NULL REFERENCES balance_accounts(id),
    kind TEXT NOT NULL REFERENCES balance_kinds(kind),
    below TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (account_id, kind)
  ) STRICT;
`;
