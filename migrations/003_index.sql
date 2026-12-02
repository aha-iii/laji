-- 代码索引（laji-index）。存放在独立数据库 index.db（与 state.db 分离：
-- 索引体量大、可随时重建；rebuild 只需清空本库对应 workspace 的行）。
-- 所有表以 workspace_root（canonical 绝对路径）分键，一个库服务多个工作区。

-- 已索引文件；增量判定依据 mtime_ms + size，二者变化后再比对 content_hash。
CREATE TABLE IF NOT EXISTS index_files (
  workspace_root TEXT NOT NULL,
  path           TEXT NOT NULL,            -- 相对 workspace，'/' 分隔
  mtime_ms       INTEGER NOT NULL,
  size           INTEGER NOT NULL,
  content_hash   TEXT NOT NULL,            -- blake3 hex
  language       TEXT NOT NULL,            -- rust|typescript|tsx|javascript|python|go|text
  indexed_at_ms  INTEGER NOT NULL,
  PRIMARY KEY (workspace_root, path)
);

-- 分块：tree-sitter 定义块或按行窗口。text 为原文，供检索结果直接展示。
CREATE TABLE IF NOT EXISTS index_chunks (
  chunk_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_root TEXT NOT NULL,
  path           TEXT NOT NULL,
  start_line     INTEGER NOT NULL,         -- 1-based，含
  end_line       INTEGER NOT NULL,         -- 1-based，含
  kind           TEXT NOT NULL,            -- function|struct|class|impl|module|window
  symbol         TEXT,                     -- 定义名；window/module 为 NULL
  text           TEXT NOT NULL,
  token_count    INTEGER NOT NULL          -- BM25 文档长度
);
CREATE INDEX IF NOT EXISTS idx_index_chunks_file ON index_chunks(workspace_root, path);

-- 倒排索引：term → chunk 与词频。删除文件时按 chunk_id 级联清理（由应用层完成）。
CREATE TABLE IF NOT EXISTS index_postings (
  workspace_root TEXT NOT NULL,
  term           TEXT NOT NULL,
  chunk_id       INTEGER NOT NULL,
  tf             INTEGER NOT NULL,
  PRIMARY KEY (workspace_root, term, chunk_id)
);
CREATE INDEX IF NOT EXISTS idx_index_postings_chunk ON index_postings(chunk_id);

-- 符号表：tree-sitter 提取的定义。signature 为定义首行（去缩进），供 repo map 使用。
CREATE TABLE IF NOT EXISTS index_symbols (
  workspace_root TEXT NOT NULL,
  path           TEXT NOT NULL,
  name           TEXT NOT NULL,
  kind           TEXT NOT NULL,
  start_line     INTEGER NOT NULL,
  end_line       INTEGER NOT NULL,
  signature      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_index_symbols_name ON index_symbols(workspace_root, name);
CREATE INDEX IF NOT EXISTS idx_index_symbols_file ON index_symbols(workspace_root, path);

-- 可选向量：little-endian f32 数组；dim 与 model 一起记录，模型切换时整表失效重算。
CREATE TABLE IF NOT EXISTS index_embeddings (
  chunk_id       INTEGER PRIMARY KEY,
  workspace_root TEXT NOT NULL,
  model          TEXT NOT NULL,
  dim            INTEGER NOT NULL,
  vector         BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_index_embeddings_ws ON index_embeddings(workspace_root);

-- 每个 workspace 的索引元数据；status 供 IndexStatus RPC 展示。
CREATE TABLE IF NOT EXISTS index_workspaces (
  workspace_root  TEXT PRIMARY KEY,
  file_count      INTEGER NOT NULL DEFAULT 0,
  chunk_count     INTEGER NOT NULL DEFAULT 0,
  symbol_count    INTEGER NOT NULL DEFAULT 0,
  last_indexed_ms INTEGER NOT NULL DEFAULT 0,
  last_duration_ms INTEGER NOT NULL DEFAULT 0
);
