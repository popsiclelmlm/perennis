export const retrievalMigration = `
  DROP INDEX resource_leases_one_pending;
  DROP INDEX resource_leases_period;
  ALTER TABLE resource_leases RENAME TO previous_resource_leases;
  CREATE TABLE resource_leases (
    id TEXT PRIMARY KEY,
    period TEXT NOT NULL,
    capability TEXT NOT NULL,
    reserved INTEGER NOT NULL CHECK(reserved>=0),
    actual INTEGER CHECK(actual BETWEEN 0 AND reserved),
    lane TEXT NOT NULL DEFAULT 'legacy' CHECK(lane IN ('legacy','foreground','background')),
    session_id TEXT,
    request_id TEXT,
    parent_id TEXT REFERENCES resource_leases(id),
    state_version INTEGER,
    expires_at INTEGER,
    requested TEXT CHECK(json_valid(requested)),
    consumed TEXT CHECK(json_valid(consumed)),
    stopping INTEGER NOT NULL DEFAULT 0 CHECK(stopping IN (0,1))
  ) STRICT;
  INSERT INTO resource_leases(id,period,capability,reserved,actual)
  SELECT id,period,capability,reserved,actual FROM previous_resource_leases;
  DROP TABLE previous_resource_leases;
  CREATE INDEX resource_leases_period ON resource_leases(period,parent_id);
  CREATE INDEX resource_leases_parent ON resource_leases(parent_id);
  CREATE INDEX resource_leases_session ON resource_leases(session_id,parent_id);
  CREATE UNIQUE INDEX resource_leases_legacy_pending ON resource_leases((1)) WHERE lane='legacy' AND actual IS NULL;
  CREATE UNIQUE INDEX resource_leases_requests ON resource_leases(session_id,request_id) WHERE request_id IS NOT NULL;

  CREATE TABLE model_dispatches (
    id TEXT PRIMARY KEY,
    lease_id TEXT NOT NULL UNIQUE REFERENCES resource_leases(id),
    session_id TEXT NOT NULL,
    model TEXT NOT NULL,
    profile TEXT NOT NULL,
    correlation_id TEXT,
    request_index INTEGER NOT NULL,
    dispatched_at INTEGER NOT NULL,
    input_reserved INTEGER NOT NULL,
    output_reserved INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','settled','reconcile'))
  ) STRICT;
  CREATE INDEX model_dispatches_at ON model_dispatches(dispatched_at);
  ALTER TABLE usage_ledger ADD COLUMN dispatch_id TEXT REFERENCES model_dispatches(id);
  CREATE UNIQUE INDEX usage_dispatch ON usage_ledger(dispatch_id) WHERE dispatch_id IS NOT NULL;
  CREATE INDEX memory_outbox_retry ON memory_outbox(attempts,event_seq) WHERE published=0;

  CREATE TABLE memory_entity_projection (
    owner_id TEXT NOT NULL, entity_id TEXT NOT NULL, commit_seq INTEGER NOT NULL REFERENCES memory_versions(commit_seq),
    PRIMARY KEY(owner_id,entity_id,commit_seq)
  ) WITHOUT ROWID, STRICT;
  INSERT OR IGNORE INTO memory_entity_projection
    SELECT m.owner_id,entity.value,m.commit_seq FROM memory_versions m,json_each(m.revision,'$.entityIds') entity;
  CREATE TABLE memory_record_evidence (
    commit_seq INTEGER NOT NULL REFERENCES memory_versions(commit_seq),
    owner_id TEXT NOT NULL, event_id TEXT NOT NULL REFERENCES events(id), sha256 TEXT NOT NULL,
    PRIMARY KEY(commit_seq,owner_id,event_id)
  ) WITHOUT ROWID, STRICT;
  CREATE TABLE memory_feedback (
    session_id TEXT PRIMARY KEY,
    outcome_id TEXT NOT NULL UNIQUE REFERENCES events(id)
  ) STRICT;
  CREATE TABLE memory_reinforcement (
    revision_seq INTEGER NOT NULL REFERENCES memory_versions(commit_seq),
    feedback_seq INTEGER NOT NULL REFERENCES events(seq),
    observed_at INTEGER NOT NULL,
    PRIMARY KEY(revision_seq,feedback_seq)
  ) WITHOUT ROWID, STRICT;
`;
