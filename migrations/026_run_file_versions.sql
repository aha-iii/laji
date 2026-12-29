-- File state seen by this run. A NULL digest means a file must be absent
-- or explicitly read before replacement. Never store file contents here.
CREATE TABLE run_file_versions (
    run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
    rel_path TEXT NOT NULL,
    digest BLOB CHECK (digest IS NULL OR length(digest) = 32),
    PRIMARY KEY (run_id, rel_path)
) WITHOUT ROWID;
