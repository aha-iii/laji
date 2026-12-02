-- Phase 2：git 增量元数据、LSP 离线缓存、符号引用图、ANN 快照。

ALTER TABLE index_files ADD COLUMN git_blob_id TEXT NOT NULL DEFAULT '';
ALTER TABLE index_workspaces ADD COLUMN merkle_root TEXT NOT NULL DEFAULT '';
ALTER TABLE index_workspaces ADD COLUMN git_head TEXT NOT NULL DEFAULT '';

-- IDE 桥 / 后续 batch LSP 写入的 definition|references 结果；供 find_references 离线命中。
CREATE TABLE IF NOT EXISTS index_lsp_locations (
  workspace_root TEXT NOT NULL,
  anchor_path    TEXT NOT NULL,
  anchor_line    INTEGER NOT NULL,
  anchor_column  INTEGER NOT NULL,
  query_kind     TEXT NOT NULL,            -- definition | references
  symbol_name    TEXT NOT NULL DEFAULT '',
  result_path    TEXT NOT NULL,
  result_line    INTEGER NOT NULL,
  result_column  INTEGER NOT NULL DEFAULT 1,
  cached_at_ms   INTEGER NOT NULL,
  PRIMARY KEY (workspace_root, anchor_path, anchor_line, anchor_column, query_kind, result_path, result_line)
);
CREATE INDEX IF NOT EXISTS idx_index_lsp_locations_symbol
  ON index_lsp_locations(workspace_root, symbol_name, query_kind);

-- 词法 mention → 解析到的定义（symbol graph 边）；LSP 缓存命中时另写 source=lsp。
CREATE TABLE IF NOT EXISTS index_symbol_edges (
  workspace_root TEXT NOT NULL,
  from_path      TEXT NOT NULL,
  from_line      INTEGER NOT NULL,
  symbol_key     TEXT NOT NULL,
  def_path       TEXT NOT NULL,
  def_line       INTEGER NOT NULL,
  source         TEXT NOT NULL DEFAULT 'lexical',
  PRIMARY KEY (workspace_root, from_path, from_line, symbol_key, def_path, def_line)
);
CREATE INDEX IF NOT EXISTS idx_index_symbol_edges_key
  ON index_symbol_edges(workspace_root, symbol_key);

-- USearch HNSW 快照；merkle_root 变化即失效重建。
CREATE TABLE IF NOT EXISTS index_ann_snapshots (
  workspace_root TEXT NOT NULL,
  model          TEXT NOT NULL,
  dim            INTEGER NOT NULL,
  vector_count   INTEGER NOT NULL,
  merkle_root    TEXT NOT NULL,
  index_blob     BLOB NOT NULL,
  PRIMARY KEY (workspace_root, model)
);
