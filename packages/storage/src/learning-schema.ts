export const learningMigration = `
  CREATE TABLE learning_ingest (
    entry INTEGER PRIMARY KEY, owner TEXT NOT NULL, experience TEXT NOT NULL, known_seq INTEGER NOT NULL REFERENCES events(seq),
    environment TEXT NOT NULL, effect TEXT NOT NULL, action TEXT NOT NULL, outcome TEXT NOT NULL,
    cluster TEXT, observed_at INTEGER NOT NULL,
    trace TEXT NOT NULL, independent INTEGER NOT NULL CHECK(independent IN (0,1)),
    UNIQUE(owner,experience), FOREIGN KEY(owner,experience) REFERENCES skill_experiences(owner,id)
  ) STRICT;
  INSERT INTO learning_ingest(owner,experience,known_seq,environment,effect,action,outcome,observed_at,trace,independent)
    SELECT x.owner,x.id,x.seq,json_extract(x.episode,'$.environmentVersion'),json_extract(x.episode,'$.effect'),
      json_extract(x.episode,'$.action'),json_extract(x.episode,'$.outcome'),e.timestamp,
      json_extract(x.episode,'$.actionTrace.eventId'),
      row_number() OVER (PARTITION BY x.owner,json_extract(x.episode,'$.actionTrace.eventId') ORDER BY x.seq,x.id)=1
    FROM skill_experiences x JOIN events e ON e.seq=x.seq ORDER BY x.seq,x.owner,x.id;
  CREATE UNIQUE INDEX learning_ingest_trace ON learning_ingest(owner,trace) WHERE independent=1;
  CREATE INDEX learning_ingest_outcomes ON learning_ingest(owner,cluster,action,outcome,known_seq,observed_at);
  CREATE INDEX learning_ingest_cluster_cut ON learning_ingest(owner,cluster,known_seq) WHERE independent=1;
  CREATE TABLE learning_checkpoint (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), generation INTEGER NOT NULL, entry INTEGER NOT NULL
  ) STRICT;
  INSERT INTO learning_checkpoint VALUES (1,-1,0);
  CREATE TABLE learning_clusters (
    generation INTEGER NOT NULL, owner TEXT NOT NULL, cluster TEXT NOT NULL, effect TEXT NOT NULL, environment TEXT NOT NULL,
    descriptor TEXT NOT NULL CHECK(json_valid(descriptor)), stats TEXT NOT NULL CHECK(json_valid(stats)),
    PRIMARY KEY(generation,owner,cluster)
  ) WITHOUT ROWID, STRICT;
  CREATE INDEX learning_cluster_scope ON learning_clusters(generation,owner,effect,environment,cluster);
  CREATE TABLE learning_members (
    generation INTEGER NOT NULL, owner TEXT NOT NULL, cluster TEXT NOT NULL, entry INTEGER NOT NULL REFERENCES learning_ingest(entry),
    known_seq INTEGER NOT NULL REFERENCES events(seq), observed_at INTEGER NOT NULL,
    category TEXT NOT NULL, priority TEXT NOT NULL, PRIMARY KEY(generation,owner,cluster,entry)
  ) WITHOUT ROWID, STRICT;
  CREATE INDEX learning_members_split ON learning_members(generation,owner,cluster,observed_at,known_seq,entry);
  CREATE INDEX learning_members_known ON learning_members(generation,owner,cluster,known_seq);
  CREATE INDEX learning_members_sample ON learning_members(generation,owner,cluster,category,priority,entry);
  CREATE TABLE learning_schema_versions (
    seq INTEGER PRIMARY KEY REFERENCES memory_versions(commit_seq), owner TEXT NOT NULL, cluster TEXT NOT NULL,
    effect TEXT NOT NULL, environment TEXT NOT NULL, action TEXT NOT NULL, watermark INTEGER NOT NULL REFERENCES events(seq),
    trained_until INTEGER NOT NULL, report TEXT NOT NULL CHECK(json_valid(report)), source_guard TEXT NOT NULL CHECK(json_valid(source_guard)),
    attempt TEXT NOT NULL UNIQUE
  ) STRICT;
  CREATE INDEX learning_schema_active ON learning_schema_versions(owner,cluster,action,seq);
  CREATE TABLE learning_schema_dependencies (
    child INTEGER NOT NULL REFERENCES learning_schema_versions(seq), ancestor INTEGER NOT NULL REFERENCES learning_schema_versions(seq),
    PRIMARY KEY(child,ancestor)
  ) WITHOUT ROWID, STRICT;
  CREATE INDEX learning_schema_reverse ON learning_schema_dependencies(ancestor,child);
  CREATE TABLE learning_counterexample_work (
    entry INTEGER PRIMARY KEY REFERENCES learning_ingest(entry), root_cursor INTEGER NOT NULL DEFAULT 0,
    active_root INTEGER, child_cursor INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0 CHECK(completed IN (0,1))
  ) STRICT;
  CREATE INDEX learning_counterexample_pending ON learning_counterexample_work(entry) WHERE completed=0;
  CREATE TABLE learning_revalidations (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('skill','schema')),
    target TEXT NOT NULL, environment TEXT NOT NULL, trigger_seq INTEGER NOT NULL REFERENCES events(seq),
    requested TEXT CHECK(requested IS NULL OR json_valid(requested)), result TEXT
  ) STRICT;
  CREATE INDEX learning_revalidation_owner ON learning_revalidations(owner,kind,trigger_seq);
  CREATE INDEX learning_revalidation_result ON learning_revalidations(kind,result);
  CREATE TABLE learning_drift_checkpoint (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), seq INTEGER NOT NULL
  ) STRICT;
  INSERT INTO learning_drift_checkpoint VALUES (1,0);
  CREATE INDEX skill_learning_drift_order ON skill_drift(seq);
`;
