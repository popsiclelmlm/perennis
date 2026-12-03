export const skillMigration = `
  CREATE INDEX experience_terminal_events ON events(type,seq) WHERE type IN ('experience.recorded','goal.failed');
  CREATE INDEX experience_action_failure ON events(json_extract(payload,'$.observationId'),seq)
    WHERE type='action.failed' AND source='cognition';

  CREATE TABLE skill_experiences (
    owner TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL REFERENCES events(seq),
    episode TEXT NOT NULL CHECK(json_valid(episode)), PRIMARY KEY(owner,id)
  ) WITHOUT ROWID, STRICT;
  CREATE TABLE skill_experience_cursor (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), seq INTEGER NOT NULL
  ) STRICT;
  INSERT INTO skill_experience_cursor VALUES (1,0);
  CREATE TABLE skill_compile_jobs (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, request TEXT NOT NULL CHECK(json_valid(request)),
    source_seq INTEGER NOT NULL REFERENCES events(seq), compiler TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('queued','verifying','verified','published','rejected')),
    latest_attempt TEXT
  ) STRICT;
  CREATE INDEX skill_compile_ready ON skill_compile_jobs(status,source_seq,id);
  CREATE TABLE skill_compile_attempts (
    id TEXT PRIMARY KEY, job TEXT NOT NULL REFERENCES skill_compile_jobs(id),
    base_version INTEGER, base_seq INTEGER, version INTEGER NOT NULL, manifest TEXT NOT NULL CHECK(json_valid(manifest)),
    program TEXT NOT NULL CHECK(json_valid(program)), guard TEXT NOT NULL CHECK(json_valid(guard)), guard_ref TEXT NOT NULL,
    report TEXT CHECK(report IS NULL OR json_valid(report)), report_ref TEXT,
    state TEXT NOT NULL CHECK(state IN ('verifying','verified','rejected','source_changed','published')),
    result_seq INTEGER REFERENCES events(seq)
  ) STRICT;
  CREATE TABLE skill_versions (
    owner TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, effect TEXT NOT NULL, environment TEXT NOT NULL,
    attempt TEXT NOT NULL UNIQUE REFERENCES skill_compile_attempts(id), seq INTEGER NOT NULL UNIQUE REFERENCES events(seq),
    state TEXT NOT NULL DEFAULT 'approved' CHECK(state IN ('approved','revoked','deprecated')),
    PRIMARY KEY(owner,id,version)
  ) WITHOUT ROWID, STRICT;
  CREATE TABLE skill_heads (
    owner TEXT NOT NULL, id TEXT NOT NULL, version INTEGER, seq INTEGER NOT NULL REFERENCES events(seq),
    effect TEXT NOT NULL, PRIMARY KEY(owner,id), FOREIGN KEY(owner,id,version) REFERENCES skill_versions(owner,id,version)
  ) WITHOUT ROWID, STRICT;
  CREATE INDEX skill_head_effect ON skill_heads(owner,effect,id) WHERE version IS NOT NULL;
  CREATE TABLE skill_head_history (
    owner TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL REFERENCES events(seq), version INTEGER,
    PRIMARY KEY(owner,id,seq), FOREIGN KEY(owner,id,version) REFERENCES skill_versions(owner,id,version)
  ) WITHOUT ROWID, STRICT;
  CREATE TABLE skill_source_edges (
    owner TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL,
    source_owner TEXT NOT NULL, source_kind TEXT NOT NULL, source_id TEXT NOT NULL, source_version INTEGER NOT NULL,
    PRIMARY KEY(owner,id,version,source_owner,source_kind,source_id,source_version),
    FOREIGN KEY(owner,id,version) REFERENCES skill_versions(owner,id,version)
  ) WITHOUT ROWID, STRICT;
  CREATE INDEX skill_source_reverse ON skill_source_edges(source_owner,source_kind,source_id,source_version);
  CREATE TABLE skill_source_epochs (
    owner TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, source_owner TEXT NOT NULL, epoch INTEGER NOT NULL,
    published_seq INTEGER NOT NULL REFERENCES events(seq), PRIMARY KEY(owner,id,version,source_owner),
    FOREIGN KEY(owner,id,version) REFERENCES skill_versions(owner,id,version)
  ) WITHOUT ROWID, STRICT;
  CREATE INDEX skill_source_epoch_propagation ON skill_source_epochs(source_owner,published_seq,epoch);
  CREATE TABLE skill_revocation_cursor (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), decision_seq INTEGER NOT NULL, after_publish_seq INTEGER NOT NULL
  ) STRICT;
  INSERT INTO skill_revocation_cursor VALUES (1,0,0);
  CREATE TABLE skill_runs (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, skill TEXT NOT NULL, version INTEGER NOT NULL,
    environment TEXT NOT NULL, bucket TEXT NOT NULL, action TEXT NOT NULL, features TEXT NOT NULL CHECK(json_valid(features)),
    before_seq INTEGER NOT NULL REFERENCES events(seq), action_seq INTEGER NOT NULL REFERENCES events(seq),
    outcome TEXT CHECK(outcome IN ('success','failure','partial','unknown')), verified_seq INTEGER UNIQUE REFERENCES events(seq),
    FOREIGN KEY(owner,skill,version) REFERENCES skill_versions(owner,id,version)
  ) STRICT;
  CREATE INDEX skill_run_verification ON skill_runs(owner,skill,version,environment,bucket,verified_seq)
    WHERE outcome IN ('success','failure');
  CREATE TABLE skill_drift (
    owner TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, environment TEXT NOT NULL, bucket TEXT NOT NULL,
    seq INTEGER NOT NULL REFERENCES events(seq), metrics TEXT NOT NULL CHECK(json_valid(metrics)),
    PRIMARY KEY(owner,id,version,environment,bucket),
    FOREIGN KEY(owner,id,version) REFERENCES skill_versions(owner,id,version)
  ) WITHOUT ROWID, STRICT;
`;
