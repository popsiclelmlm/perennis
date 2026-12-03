export const hybridMigration = `
  CREATE INDEX memory_versions_owner_commit ON memory_versions(owner_id,commit_seq);
  CREATE TABLE memory_vector_epochs (
    owner TEXT NOT NULL, epoch TEXT NOT NULL, profile TEXT NOT NULL CHECK(json_valid(profile)),
    fingerprint TEXT NOT NULL, source_seq INTEGER NOT NULL, governance_generation INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('building','ready','purged')), records INTEGER NOT NULL DEFAULT 0,
    build_id TEXT, build_until INTEGER,
    PRIMARY KEY(owner,epoch)
  ) WITHOUT ROWID, STRICT;
  CREATE TABLE memory_vector_activations (
    owner TEXT NOT NULL, seq INTEGER NOT NULL REFERENCES events(seq), epoch TEXT NOT NULL,
    PRIMARY KEY(owner,seq),
    FOREIGN KEY(owner,epoch) REFERENCES memory_vector_epochs(owner,epoch)
  ) WITHOUT ROWID, STRICT;
  CREATE TABLE memory_vector_routes (
    owner TEXT NOT NULL, epoch TEXT NOT NULL, path TEXT NOT NULL, parent TEXT NOT NULL,
    is_shard INTEGER NOT NULL CHECK(is_shard IN (0,1)), centroid BLOB NOT NULL,
    PRIMARY KEY(owner,epoch,path),
    FOREIGN KEY(owner,epoch) REFERENCES memory_vector_epochs(owner,epoch) ON DELETE CASCADE
  ) WITHOUT ROWID, STRICT;
  CREATE INDEX memory_vector_route_parent ON memory_vector_routes(owner,epoch,parent,path);
  CREATE TABLE memory_vector_cells (
    owner TEXT NOT NULL, epoch TEXT NOT NULL, shard TEXT NOT NULL, cell INTEGER NOT NULL, centroid BLOB NOT NULL,
    PRIMARY KEY(owner,epoch,shard,cell),
    FOREIGN KEY(owner,epoch) REFERENCES memory_vector_epochs(owner,epoch) ON DELETE CASCADE
  ) WITHOUT ROWID, STRICT;
  CREATE TABLE memory_vectors (
    owner TEXT NOT NULL, epoch TEXT NOT NULL, seq INTEGER NOT NULL REFERENCES memory_versions(commit_seq),
    shard TEXT NOT NULL, cell INTEGER NOT NULL, radius REAL NOT NULL, vector BLOB NOT NULL,
    PRIMARY KEY(owner,epoch,seq),
    FOREIGN KEY(owner,epoch) REFERENCES memory_vector_epochs(owner,epoch) ON DELETE CASCADE
  ) WITHOUT ROWID, STRICT;
  CREATE INDEX memory_vector_postings ON memory_vectors(owner,epoch,shard,cell,radius,seq);
  CREATE INDEX memory_vector_training ON memory_vectors(owner,epoch,shard,seq);
  CREATE INDEX memory_vector_global_cells ON memory_vector_cells(owner,epoch,cell,shard);
  CREATE TABLE memory_graph_edges (
    owner TEXT NOT NULL, source_seq INTEGER NOT NULL REFERENCES memory_versions(commit_seq),
    target_seq INTEGER NOT NULL REFERENCES memory_versions(commit_seq),
    kind TEXT NOT NULL CHECK(kind IN ('related_to','supports','contradicts','derived_from')),
    recorded_seq INTEGER NOT NULL REFERENCES events(seq), weight REAL NOT NULL CHECK(weight>0 AND weight<=1),
    valid_from INTEGER, valid_until INTEGER,
    PRIMARY KEY(owner,source_seq,kind,target_seq)
  ) WITHOUT ROWID, STRICT;
  CREATE INDEX memory_graph_reverse ON memory_graph_edges(owner,target_seq,kind,source_seq);
  CREATE INDEX memory_graph_forward_cut ON memory_graph_edges(owner,source_seq,kind,recorded_seq,target_seq);
  CREATE INDEX memory_graph_reverse_cut ON memory_graph_edges(owner,target_seq,kind,recorded_seq,source_seq);
  INSERT OR IGNORE INTO memory_graph_edges (owner,source_seq,target_seq,kind,recorded_seq,weight)
    SELECT r.owner_id,r.commit_seq,t.commit_seq,'derived_from',r.commit_seq,1.0
    FROM memory_versions r,json_each(r.revision,'$.sourceRefs') ref
    JOIN memory_versions t ON t.owner_id=r.owner_id AND t.id=json_extract(ref.value,'$.id')
      AND t.version=json_extract(ref.value,'$.version') AND t.commit_seq<r.commit_seq;
`;
