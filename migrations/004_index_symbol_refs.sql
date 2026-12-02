-- 符号引用（词法级）：索引阶段从源码块提取标识符提及，供 find_references / repo map 排序。
-- 非 LSP 级精确引用，但跨文件「谁用了这个名字」在 P1 规模足够；LSP 仍走 IDE 桥。

CREATE TABLE IF NOT EXISTS index_symbol_mentions (
  workspace_root TEXT NOT NULL,
  path           TEXT NOT NULL,            -- 提及所在文件（相对 workspace）
  line           INTEGER NOT NULL,         -- 1-based
  symbol_name    TEXT NOT NULL,            -- 源码中的标识符文本
  symbol_key     TEXT NOT NULL,            -- 小写键，用于不区分大小写的检索（Rust 仍保留原名）
  PRIMARY KEY (workspace_root, path, line, symbol_name)
);
CREATE INDEX IF NOT EXISTS idx_index_symbol_mentions_key
  ON index_symbol_mentions(workspace_root, symbol_key);
