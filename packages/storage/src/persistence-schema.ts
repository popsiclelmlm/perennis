export const persistenceMigration = `
  CREATE TABLE archive_config (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    archive_id TEXT NOT NULL,
    governance_path TEXT NOT NULL,
    governance_floor INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE archive_segments (
    id TEXT PRIMARY KEY,
    bytes INTEGER NOT NULL CHECK (bytes >= 0),
    sealed INTEGER NOT NULL CHECK (sealed IN (0, 1))
  ) STRICT;
  CREATE UNIQUE INDEX archive_one_writer ON archive_segments(sealed) WHERE sealed = 0;
  CREATE TABLE archive_pins (
    id TEXT NOT NULL, segment_id TEXT NOT NULL REFERENCES archive_segments(id), pid INTEGER NOT NULL,
    PRIMARY KEY (id, segment_id)
  ) STRICT;
  CREATE TABLE event_catalog (
    owner_id TEXT NOT NULL,
    event_id TEXT NOT NULL REFERENCES events(id),
    commit_seq INTEGER NOT NULL UNIQUE REFERENCES events(seq),
    sha256 TEXT NOT NULL,
    bytes INTEGER NOT NULL CHECK (bytes >= 0),
    title TEXT NOT NULL,
    encoding TEXT NOT NULL DEFAULT 'snapshot' CHECK (encoding IN ('snapshot','life-event')),
    segment_id TEXT REFERENCES archive_segments(id),
    frame_offset INTEGER,
    frame_length INTEGER,
    purged INTEGER NOT NULL DEFAULT 0 CHECK (purged IN (0,1)),
    PRIMARY KEY (owner_id, event_id),
    CHECK ((segment_id IS NULL AND frame_offset IS NULL AND frame_length IS NULL)
      OR (segment_id IS NOT NULL AND frame_offset >= 0 AND frame_length > 0))
  ) STRICT;
  CREATE INDEX catalog_segment ON event_catalog(segment_id, frame_offset);
  CREATE INDEX catalog_digest ON event_catalog(owner_id, sha256);
  CREATE TABLE memory_outbox (
    event_seq INTEGER PRIMARY KEY REFERENCES events(seq),
    published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0,1)),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
  ) STRICT;
  CREATE INDEX memory_outbox_pending ON memory_outbox(event_seq) WHERE published=0;
  CREATE VIRTUAL TABLE memory_fts USING fts5(title, body, tokenize='unicode61');
  INSERT INTO memory_fts(memory_fts,rank) VALUES ('secure-delete',1);
  CREATE TABLE note_bindings (
    owner_id TEXT NOT NULL,
    path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    body TEXT,
    sources TEXT NOT NULL CHECK (json_valid(sources)),
    PRIMARY KEY (owner_id, path)
  ) STRICT;
  CREATE TABLE note_workspaces (
    owner_id TEXT NOT NULL,
    root TEXT NOT NULL,
    PRIMARY KEY (owner_id, root)
  ) STRICT;

  -- Legacy feeds retain the original observing event ID, including identical snapshots.
  INSERT INTO event_catalog (owner_id,event_id,commit_seq,sha256,bytes,title)
  SELECT r.identity_id,e.id,e.seq,s.sha256,length(CAST(s.content AS BLOB)),COALESCE(json_extract(e.payload,'$.title'),'')
  FROM events e
  JOIN source_snapshots s ON s.sha256=json_extract(e.payload,'$.snapshot')
  CROSS JOIN runtime_state r
  WHERE e.type='perception.observed' AND e.source='feed.sensor'
    AND json_extract(e.payload,'$.type')='feed.item';
  INSERT INTO memory_outbox (event_seq) SELECT commit_seq FROM event_catalog;
  INSERT OR IGNORE INTO memory_outbox (event_seq) SELECT commit_seq FROM memory_versions;
`;
