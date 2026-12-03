export const memoryCatalogMigration = `
  CREATE TABLE memory_versions (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version >= 1),
    commit_seq INTEGER NOT NULL UNIQUE REFERENCES events(seq),
    committed_at INTEGER NOT NULL,
    revision TEXT NOT NULL CHECK (json_valid(revision) AND json_type(revision) = 'object'),
    PRIMARY KEY (owner_id, id, version)
  ) STRICT;

  CREATE INDEX memory_versions_visible ON memory_versions(owner_id, id, commit_seq DESC);

  CREATE TABLE memory_heads (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    current_version INTEGER NOT NULL,
    PRIMARY KEY (owner_id, id),
    FOREIGN KEY (owner_id, id, current_version) REFERENCES memory_versions(owner_id, id, version)
  ) STRICT;
`;
