-- Checkpoint：Run 内写类工具落盘前的文件快照，用于 `checkpoints restore`。
--
-- checkpoints        一个 Run 开始时建一条；restore 前再为「当前状态」建一条（label 以 "undo:" 开头）。
-- checkpoint_blobs   按 sha256 去重的文件内容；同一内容跨 checkpoint 只存一份。
-- checkpoint_files   (checkpoint, 路径) → 修改前状态；同一路径只保留第一次快照（INSERT OR IGNORE）。
--
-- state 取值：1 = content（blob_sha 指向 blobs）；2 = absent（修改前文件不存在，restore 时删除）；
--             3 = too_large（超过 core::MAX_SNAPSHOT_BYTES 未保存内容，restore 时跳过并报告）。
CREATE TABLE IF NOT EXISTS checkpoints (
  checkpoint_id  TEXT PRIMARY KEY,
  run_id         TEXT NOT NULL,
  workspace_root TEXT NOT NULL,
  label          TEXT NOT NULL,
  created_at_ms  INTEGER NOT NULL,
  FOREIGN KEY (run_id) REFERENCES runs(run_id)
);

CREATE INDEX IF NOT EXISTS idx_checkpoints_run ON checkpoints(run_id, created_at_ms);

CREATE TABLE IF NOT EXISTS checkpoint_blobs (
  sha256   TEXT PRIMARY KEY,
  size     INTEGER NOT NULL,
  content  BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS checkpoint_files (
  checkpoint_id  TEXT NOT NULL,
  rel_path       TEXT NOT NULL,
  state          INTEGER NOT NULL,
  blob_sha       TEXT,
  size           INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (checkpoint_id, rel_path),
  FOREIGN KEY (checkpoint_id) REFERENCES checkpoints(checkpoint_id),
  FOREIGN KEY (blob_sha) REFERENCES checkpoint_blobs(sha256)
);
