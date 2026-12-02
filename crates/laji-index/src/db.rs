//! `index.db` 的读写（rusqlite，同步）。DDL 由 `laji-store::INDEX_MIGRATIONS` 提供，
//! 本模块只做 DML；所有查询带 `workspace_root` 条件。
//!
//! 调用方（[`crate::Indexer`]）在 `spawn_blocking` 中持有连接锁，本模块不关心异步。

use std::collections::HashMap;
use std::path::Path;

use laji_core::{AgentError, AgentResult};
use laji_store::{run_migrations, INDEX_MIGRATIONS};
use rusqlite::{params, Connection, OptionalExtension};

use crate::chunk::{Chunk, Symbol};
use crate::refs;
use crate::tokenize::term_frequencies;

/// BM25 参数：k1 控制词频饱和（常用默认 1.2）；b 控制文档长度归一化。
/// b 取 0.5 而非文献默认 0.75：代码块长度差异是结构性的（一行 `use` vs 一个函数），
/// 过强的长度归一化会让只提及一次的短 import 块压过真正的定义块。
const BM25_K1: f64 = 1.2;
const BM25_B: f64 = 0.5;

/// 符号名在索引文本中的重复次数：定义块对其符号名的查询应稳定排在引用块之前。
const SYMBOL_BOOST_REPEAT: usize = 3;

/// `IN (...)` 参数分批大小；SQLite 默认变量上限 32766，取远低于上限的整批。
const IN_BATCH: usize = 400;

pub struct IndexDb {
    conn: Connection,
}

#[derive(Debug, Clone)]
pub struct FileMeta {
    pub path: String,
    pub mtime_ms: i64,
    pub size: i64,
    pub content_hash: String,
    /// `git hash-object`；非 git 仓库为空。
    pub git_blob_id: String,
}

#[derive(Debug, Clone)]
pub struct ChunkRow {
    pub chunk_id: i64,
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub kind: String,
    pub symbol: Option<String>,
    pub text: String,
}

#[derive(Debug, Clone)]
pub struct SymbolRow {
    pub path: String,
    pub name: String,
    pub kind: String,
    pub start_line: u32,
    pub end_line: u32,
    pub signature: String,
}

/// 词法级符号引用命中（`index_symbol_mentions`）。
#[derive(Debug, Clone)]
pub struct SymbolRefRow {
    pub path: String,
    pub line: u32,
    pub symbol_name: String,
}

#[derive(Debug, Clone)]
pub struct SymbolMentionRow {
    pub path: String,
    pub line: u32,
    pub symbol_name: String,
    pub symbol_key: String,
}

#[derive(Debug, Clone, Default)]
pub struct WorkspaceMeta {
    pub file_count: u64,
    pub chunk_count: u64,
    pub symbol_count: u64,
    pub embedding_count: u64,
    pub last_indexed_ms: i64,
    pub last_duration_ms: i64,
}

fn db_err(e: impl std::fmt::Display) -> AgentError {
    AgentError::Store(format!("index db: {e}"))
}

impl IndexDb {
    pub fn open(path: &Path) -> AgentResult<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| db_err(format!("create {}: {e}", parent.display())))?;
        }
        let conn = Connection::open(path).map_err(db_err)?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;",
        )
        .map_err(db_err)?;
        Self::init(conn)
    }

    pub fn open_in_memory() -> AgentResult<Self> {
        Self::init(Connection::open_in_memory().map_err(db_err)?)
    }

    fn init(mut conn: Connection) -> AgentResult<Self> {
        run_migrations(&mut conn, INDEX_MIGRATIONS)?;
        Ok(Self { conn })
    }

    // ---- 文件与增量 ----------------------------------------------------------

    pub fn list_files(&self, ws: &str) -> AgentResult<HashMap<String, FileMeta>> {
        let mut stmt = self
            .conn
            .prepare("SELECT path, mtime_ms, size, content_hash, git_blob_id FROM index_files WHERE workspace_root = ?1")
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![ws], |r| {
                Ok(FileMeta {
                    path: r.get(0)?,
                    mtime_ms: r.get(1)?,
                    size: r.get(2)?,
                    content_hash: r.get(3)?,
                    git_blob_id: r.get(4)?,
                })
            })
            .map_err(db_err)?;
        let mut out = HashMap::new();
        for r in rows {
            let m = r.map_err(db_err)?;
            out.insert(m.path.clone(), m);
        }
        Ok(out)
    }

    /// 仅内容未变但 mtime/size 变了：刷新元数据，不重建块。
    pub fn touch_file(&self, ws: &str, meta: &FileMeta, now_ms: i64) -> AgentResult<()> {
        self.conn
            .execute(
                "UPDATE index_files SET mtime_ms = ?3, size = ?4, git_blob_id = ?5, indexed_at_ms = ?6 WHERE workspace_root = ?1 AND path = ?2",
                params![ws, meta.path, meta.mtime_ms, meta.size, meta.git_blob_id, now_ms],
            )
            .map_err(db_err)?;
        Ok(())
    }

    /// 事务内替换一个文件的全部派生数据（块、倒排、符号、向量）。
    pub fn replace_file(
        &mut self,
        ws: &str,
        meta: &FileMeta,
        language: &str,
        chunks: &[Chunk],
        symbols: &[Symbol],
        now_ms: i64,
    ) -> AgentResult<()> {
        let tx = self.conn.transaction().map_err(db_err)?;
        delete_file_rows(&tx, ws, &meta.path)?;
        tx.execute(
            "INSERT OR REPLACE INTO index_files (workspace_root, path, mtime_ms, size, content_hash, git_blob_id, language, indexed_at_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![ws, meta.path, meta.mtime_ms, meta.size, meta.content_hash, meta.git_blob_id, language, now_ms],
        )
        .map_err(db_err)?;
        {
            let mut ins_chunk = tx
                .prepare(
                    "INSERT INTO index_chunks (workspace_root, path, start_line, end_line, kind, symbol, text, token_count) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                )
                .map_err(db_err)?;
            let mut ins_post = tx
                .prepare("INSERT OR REPLACE INTO index_postings (workspace_root, term, chunk_id, tf) VALUES (?1, ?2, ?3, ?4)")
                .map_err(db_err)?;
            for c in chunks {
                // 符号名参与索引并加权：查询 "ContextBudget" 应命中定义块而不是某个 `use`。
                let indexed_text = match &c.symbol {
                    Some(s) => {
                        let mut t = String::with_capacity(
                            c.text.len() + (s.len() + 1) * SYMBOL_BOOST_REPEAT,
                        );
                        for _ in 0..SYMBOL_BOOST_REPEAT {
                            t.push_str(s);
                            t.push('\n');
                        }
                        t.push_str(&c.text);
                        t
                    }
                    None => c.text.clone(),
                };
                let (tf, n) = term_frequencies(&indexed_text);
                ins_chunk
                    .execute(params![
                        ws,
                        c.path,
                        c.start_line,
                        c.end_line,
                        c.kind.as_str(),
                        c.symbol,
                        c.text,
                        n
                    ])
                    .map_err(db_err)?;
                let chunk_id = tx.last_insert_rowid();
                for (term, f) in tf {
                    ins_post
                        .execute(params![ws, term, chunk_id, f])
                        .map_err(db_err)?;
                }
            }
            let mut ins_sym = tx
                .prepare("INSERT INTO index_symbols (workspace_root, path, name, kind, start_line, end_line, signature) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
                .map_err(db_err)?;
            for s in symbols {
                ins_sym
                    .execute(params![
                        ws,
                        meta.path,
                        s.name,
                        s.kind,
                        s.start_line,
                        s.end_line,
                        s.signature
                    ])
                    .map_err(db_err)?;
            }
            let mut ins_mention = tx
                .prepare(
                    "INSERT OR REPLACE INTO index_symbol_mentions (workspace_root, path, line, symbol_name, symbol_key) VALUES (?1, ?2, ?3, ?4, ?5)",
                )
                .map_err(db_err)?;
            for c in chunks {
                for (line, name, key) in refs::mentions_in_chunk(&c.text, c.start_line) {
                    ins_mention
                        .execute(params![ws, meta.path, line, name, key])
                        .map_err(db_err)?;
                }
            }
        }
        tx.commit().map_err(db_err)
    }

    pub fn delete_file(&mut self, ws: &str, path: &str) -> AgentResult<()> {
        let tx = self.conn.transaction().map_err(db_err)?;
        delete_file_rows(&tx, ws, path)?;
        tx.commit().map_err(db_err)
    }

    pub fn delete_workspace(&mut self, ws: &str) -> AgentResult<()> {
        let tx = self.conn.transaction().map_err(db_err)?;
        for table in [
            "index_postings",
            "index_embeddings",
            "index_ann_snapshots",
            "index_lsp_locations",
            "index_symbol_edges",
            "index_chunks",
            "index_symbols",
            "index_symbol_mentions",
            "index_files",
            "index_workspaces",
        ] {
            tx.execute(
                &format!("DELETE FROM {table} WHERE workspace_root = ?1"),
                params![ws],
            )
            .map_err(db_err)?;
        }
        tx.commit().map_err(db_err)
    }

    pub fn workspace_meta(&self, ws: &str) -> AgentResult<Option<WorkspaceMeta>> {
        let meta = self
            .conn
            .query_row(
                "SELECT file_count, chunk_count, symbol_count, last_indexed_ms, last_duration_ms FROM index_workspaces WHERE workspace_root = ?1",
                params![ws],
                |r| {
                    Ok(WorkspaceMeta {
                        file_count: r.get::<_, i64>(0)? as u64,
                        chunk_count: r.get::<_, i64>(1)? as u64,
                        symbol_count: r.get::<_, i64>(2)? as u64,
                        embedding_count: 0,
                        last_indexed_ms: r.get(3)?,
                        last_duration_ms: r.get(4)?,
                    })
                },
            )
            .optional()
            .map_err(db_err)?;
        let Some(mut meta) = meta else {
            return Ok(None);
        };
        meta.embedding_count = self
            .conn
            .query_row(
                "SELECT COUNT(*) FROM index_embeddings WHERE workspace_root = ?1",
                params![ws],
                |r| r.get::<_, i64>(0),
            )
            .map_err(db_err)? as u64;
        Ok(Some(meta))
    }

    /// 重新统计并写入 workspace 元数据；每次索引结束调用。
    pub fn refresh_workspace_meta(
        &self,
        ws: &str,
        now_ms: i64,
        duration_ms: i64,
        merkle_root: &str,
        git_head: &str,
    ) -> AgentResult<WorkspaceMeta> {
        let count = |sql: &str| -> AgentResult<i64> {
            self.conn
                .query_row(sql, params![ws], |r| r.get::<_, i64>(0))
                .map_err(db_err)
        };
        let files = count("SELECT COUNT(*) FROM index_files WHERE workspace_root = ?1")?;
        let chunks = count("SELECT COUNT(*) FROM index_chunks WHERE workspace_root = ?1")?;
        let symbols = count("SELECT COUNT(*) FROM index_symbols WHERE workspace_root = ?1")?;
        let embeddings = count("SELECT COUNT(*) FROM index_embeddings WHERE workspace_root = ?1")?;
        self.conn
            .execute(
                "INSERT INTO index_workspaces (workspace_root, file_count, chunk_count, symbol_count, last_indexed_ms, last_duration_ms, merkle_root, git_head)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(workspace_root) DO UPDATE SET file_count = excluded.file_count, chunk_count = excluded.chunk_count,
                 symbol_count = excluded.symbol_count, last_indexed_ms = excluded.last_indexed_ms, last_duration_ms = excluded.last_duration_ms,
                 merkle_root = excluded.merkle_root, git_head = excluded.git_head",
                params![ws, files, chunks, symbols, now_ms, duration_ms, merkle_root, git_head],
            )
            .map_err(db_err)?;
        Ok(WorkspaceMeta {
            file_count: files as u64,
            chunk_count: chunks as u64,
            symbol_count: symbols as u64,
            embedding_count: embeddings as u64,
            last_indexed_ms: now_ms,
            last_duration_ms: duration_ms,
        })
    }

    // ---- 检索 ------------------------------------------------------------------

    /// BM25：返回 `(chunk_id, score)` 降序，最多 `limit` 条。`terms` 为已 token 化的查询。
    pub fn search_bm25(
        &self,
        ws: &str,
        terms: &[String],
        limit: usize,
    ) -> AgentResult<Vec<(i64, f64)>> {
        if terms.is_empty() {
            return Ok(Vec::new());
        }
        let (n_docs, avgdl): (i64, f64) = self
            .conn
            .query_row(
                "SELECT COUNT(*), COALESCE(AVG(token_count), 0) FROM index_chunks WHERE workspace_root = ?1",
                params![ws],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(db_err)?;
        if n_docs == 0 {
            return Ok(Vec::new());
        }
        let avgdl = if avgdl <= 0.0 { 1.0 } else { avgdl };
        let mut stmt = self
            .conn
            .prepare(
                "SELECT p.chunk_id, p.tf, c.token_count FROM index_postings p
                 JOIN index_chunks c ON c.chunk_id = p.chunk_id
                 WHERE p.workspace_root = ?1 AND p.term = ?2",
            )
            .map_err(db_err)?;
        let mut scores: HashMap<i64, f64> = HashMap::new();
        // 同一 term 在查询中重复出现按一次计；权重由 idf 决定。
        let mut seen = std::collections::HashSet::new();
        for term in terms {
            if !seen.insert(term.as_str()) {
                continue;
            }
            let rows: Vec<(i64, i64, i64)> = stmt
                .query_map(params![ws, term], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .map_err(db_err)?
                .collect::<Result<_, _>>()
                .map_err(db_err)?;
            let df = rows.len() as f64;
            if df == 0.0 {
                continue;
            }
            let idf = ((n_docs as f64 - df + 0.5) / (df + 0.5) + 1.0).ln();
            for (chunk_id, tf, dl) in rows {
                let tf = tf as f64;
                let norm = BM25_K1 * (1.0 - BM25_B + BM25_B * dl as f64 / avgdl);
                let s = idf * (tf * (BM25_K1 + 1.0)) / (tf + norm);
                *scores.entry(chunk_id).or_insert(0.0) += s;
            }
        }
        let mut out: Vec<(i64, f64)> = scores.into_iter().collect();
        out.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(a.0.cmp(&b.0))
        });
        out.truncate(limit);
        Ok(out)
    }

    pub fn load_chunks(&self, ids: &[i64]) -> AgentResult<HashMap<i64, ChunkRow>> {
        let mut out = HashMap::new();
        for batch in ids.chunks(IN_BATCH) {
            let placeholders = vec!["?"; batch.len()].join(",");
            let sql = format!(
                "SELECT chunk_id, path, start_line, end_line, kind, symbol, text FROM index_chunks WHERE chunk_id IN ({placeholders})"
            );
            let mut stmt = self.conn.prepare(&sql).map_err(db_err)?;
            let rows = stmt
                .query_map(rusqlite::params_from_iter(batch.iter()), |r| {
                    Ok(ChunkRow {
                        chunk_id: r.get(0)?,
                        path: r.get(1)?,
                        start_line: r.get::<_, i64>(2)? as u32,
                        end_line: r.get::<_, i64>(3)? as u32,
                        kind: r.get(4)?,
                        symbol: r.get(5)?,
                        text: r.get(6)?,
                    })
                })
                .map_err(db_err)?;
            for r in rows {
                let c = r.map_err(db_err)?;
                out.insert(c.chunk_id, c);
            }
        }
        Ok(out)
    }

    // ---- 符号 ------------------------------------------------------------------

    /// 精确名（大小写不敏感）优先；无结果时匹配限定名尾段（`Type::name` / `Class.name`）。
    pub fn find_symbols(&self, ws: &str, name: &str, limit: usize) -> AgentResult<Vec<SymbolRow>> {
        let exact = self.query_symbols(
            "SELECT path, name, kind, start_line, end_line, signature FROM index_symbols
             WHERE workspace_root = ?1 AND name = ?2 COLLATE NOCASE ORDER BY path, start_line LIMIT ?3",
            params![ws, name, limit as i64],
        )?;
        if !exact.is_empty() {
            return Ok(exact);
        }
        let escaped = name.replace('%', "\\%").replace('_', "\\_");
        self.query_symbols(
            "SELECT path, name, kind, start_line, end_line, signature FROM index_symbols
             WHERE workspace_root = ?1 AND (name LIKE ?2 ESCAPE '\\' OR name LIKE ?3 ESCAPE '\\')
             ORDER BY path, start_line LIMIT ?4",
            params![
                ws,
                format!("%::{escaped}"),
                format!("%.{escaped}"),
                limit as i64
            ],
        )
    }

    /// 词法级跨文件引用：在 `index_symbol_mentions` 中按符号名（不区分大小写）查找。
    pub fn find_references(
        &self,
        ws: &str,
        name: &str,
        limit: usize,
    ) -> AgentResult<Vec<SymbolRefRow>> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        let key = trimmed.to_lowercase();
        let last = trimmed
            .rsplit("::")
            .next()
            .unwrap_or(trimmed)
            .rsplit('.')
            .next()
            .unwrap_or(trimmed);
        let last_key = last.to_lowercase();
        let mut stmt = self
            .conn
            .prepare(
                "SELECT path, line, symbol_name FROM (
                SELECT path, line, symbol_name FROM index_symbol_mentions
                 WHERE workspace_root = ?1 AND (symbol_key = ?2 OR symbol_key = ?3)
                UNION
                SELECT from_path, from_line, symbol_key FROM index_symbol_edges
                 WHERE workspace_root = ?1 AND symbol_key IN (?2, ?3)
                UNION
                SELECT result_path, result_line, symbol_name FROM index_lsp_locations
                 WHERE workspace_root = ?1 AND query_kind = 'references'
                   AND (lower(symbol_name) = ?2 OR lower(symbol_name) = ?3)
             ) ORDER BY path, line LIMIT ?4",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![ws, key, last_key, limit as i64], |r| {
                Ok(SymbolRefRow {
                    path: r.get(0)?,
                    line: r.get::<_, i64>(1)? as u32,
                    symbol_name: r.get(2)?,
                })
            })
            .map_err(db_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(db_err)
    }

    pub fn all_symbol_mentions(&self, ws: &str) -> AgentResult<Vec<SymbolMentionRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT path, line, symbol_name, symbol_key FROM index_symbol_mentions WHERE workspace_root = ?1",
        ).map_err(db_err)?;
        let rows = stmt
            .query_map(params![ws], |r| {
                Ok(SymbolMentionRow {
                    path: r.get(0)?,
                    line: r.get::<_, i64>(1)? as u32,
                    symbol_name: r.get(2)?,
                    symbol_key: r.get(3)?,
                })
            })
            .map_err(db_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(db_err)
    }

    pub fn clear_symbol_edges(&mut self, ws: &str, source: &str) -> AgentResult<()> {
        self.conn
            .execute(
                "DELETE FROM index_symbol_edges WHERE workspace_root = ?1 AND source = ?2",
                params![ws, source],
            )
            .map_err(db_err)?;
        Ok(())
    }

    pub fn insert_symbol_edge(
        &mut self,
        ws: &str,
        from_path: &str,
        from_line: u32,
        symbol_key: &str,
        def_path: &str,
        def_line: u32,
        source: &str,
    ) -> AgentResult<()> {
        self.conn
            .execute(
                "INSERT OR IGNORE INTO index_symbol_edges (workspace_root, from_path, from_line, symbol_key, def_path, def_line, source)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![ws, from_path, from_line, symbol_key, def_path, def_line, source],
            )
            .map_err(db_err)?;
        Ok(())
    }

    pub fn store_lsp_locations(
        &mut self,
        ws: &str,
        anchor_path: &str,
        anchor_line: u32,
        anchor_column: u32,
        query_kind: &str,
        symbol_name: &str,
        locations: &[(String, u32, u32)],
        now_ms: i64,
    ) -> AgentResult<()> {
        let tx = self.conn.transaction().map_err(db_err)?;
        tx.execute(
            "DELETE FROM index_lsp_locations WHERE workspace_root = ?1 AND anchor_path = ?2 AND anchor_line = ?3 AND anchor_column = ?4 AND query_kind = ?5",
            params![ws, anchor_path, anchor_line, anchor_column, query_kind],
        )
        .map_err(db_err)?;
        for (path, line, col) in locations {
            tx.execute(
                "INSERT OR REPLACE INTO index_lsp_locations (workspace_root, anchor_path, anchor_line, anchor_column, query_kind, symbol_name, result_path, result_line, result_column, cached_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    ws,
                    anchor_path,
                    anchor_line,
                    anchor_column,
                    query_kind,
                    symbol_name,
                    path,
                    line,
                    col,
                    now_ms
                ],
            )
            .map_err(db_err)?;
        }
        tx.commit().map_err(db_err)
    }

    pub fn file_content_hashes(&self, ws: &str) -> AgentResult<Vec<(String, String)>> {
        let mut stmt = self
            .conn
            .prepare("SELECT path, content_hash FROM index_files WHERE workspace_root = ?1")
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![ws], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(db_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(db_err)
    }

    pub fn workspace_merkle(&self, ws: &str) -> AgentResult<Option<String>> {
        self.conn
            .query_row(
                "SELECT merkle_root FROM index_workspaces WHERE workspace_root = ?1",
                params![ws],
                |r| r.get(0),
            )
            .optional()
            .map_err(db_err)
    }

    pub fn load_ann_snapshot(
        &self,
        ws: &str,
        model: &str,
    ) -> AgentResult<Option<(String, u32, usize, Vec<u8>)>> {
        self.conn
            .query_row(
                "SELECT merkle_root, dim, vector_count, index_blob FROM index_ann_snapshots WHERE workspace_root = ?1 AND model = ?2",
                params![ws, model],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get::<_, i64>(1)? as u32,
                        r.get::<_, i64>(2)? as usize,
                        r.get(3)?,
                    ))
                },
            )
            .optional()
            .map_err(db_err)
    }

    pub fn store_ann_snapshot(
        &self,
        ws: &str,
        model: &str,
        dim: u32,
        vector_count: usize,
        merkle_root: &str,
        blob: &[u8],
    ) -> AgentResult<()> {
        self.conn
            .execute(
                "INSERT OR REPLACE INTO index_ann_snapshots (workspace_root, model, dim, vector_count, merkle_root, index_blob)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![ws, model, dim, vector_count as i64, merkle_root, blob],
            )
            .map_err(db_err)?;
        Ok(())
    }

    pub fn symbols_for_file(&self, ws: &str, path: &str) -> AgentResult<Vec<SymbolRow>> {
        self.query_symbols(
            "SELECT path, name, kind, start_line, end_line, signature FROM index_symbols
             WHERE workspace_root = ?1 AND path = ?2 ORDER BY start_line",
            params![ws, path],
        )
    }

    /// 全部符号（repo map 用）；按路径、行号排序。
    pub fn all_symbols(&self, ws: &str) -> AgentResult<Vec<SymbolRow>> {
        self.query_symbols(
            "SELECT path, name, kind, start_line, end_line, signature FROM index_symbols
             WHERE workspace_root = ?1 ORDER BY path, start_line",
            params![ws],
        )
    }

    pub fn all_file_paths(&self, ws: &str) -> AgentResult<Vec<String>> {
        let mut stmt = self
            .conn
            .prepare("SELECT path FROM index_files WHERE workspace_root = ?1 ORDER BY path")
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![ws], |r| r.get::<_, String>(0))
            .map_err(db_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(db_err)
    }

    fn query_symbols(&self, sql: &str, p: impl rusqlite::Params) -> AgentResult<Vec<SymbolRow>> {
        let mut stmt = self.conn.prepare(sql).map_err(db_err)?;
        let rows = stmt
            .query_map(p, |r| {
                Ok(SymbolRow {
                    path: r.get(0)?,
                    name: r.get(1)?,
                    kind: r.get(2)?,
                    start_line: r.get::<_, i64>(3)? as u32,
                    end_line: r.get::<_, i64>(4)? as u32,
                    signature: r.get(5)?,
                })
            })
            .map_err(db_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(db_err)
    }

    /// 每个 term 被多少个 **不同文件** 提及（repo map 的引用计数近似）。
    pub fn term_file_counts(
        &self,
        ws: &str,
        terms: &[String],
    ) -> AgentResult<HashMap<String, u32>> {
        let mut out = HashMap::new();
        for batch in terms.chunks(IN_BATCH) {
            let placeholders = vec!["?"; batch.len()].join(",");
            let sql = format!(
                "SELECT p.term, COUNT(DISTINCT c.path) FROM index_postings p
                 JOIN index_chunks c ON c.chunk_id = p.chunk_id
                 WHERE p.workspace_root = ?1 AND p.term IN ({placeholders}) GROUP BY p.term"
            );
            let mut stmt = self.conn.prepare(&sql).map_err(db_err)?;
            let mut values: Vec<&dyn rusqlite::ToSql> = vec![&ws];
            for t in batch {
                values.push(t);
            }
            let rows = stmt
                .query_map(values.as_slice(), |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as u32))
                })
                .map_err(db_err)?;
            for r in rows {
                let (t, n) = r.map_err(db_err)?;
                out.insert(t, n);
            }
        }
        Ok(out)
    }

    /// 符号名（小写键）→ 提及它的 **不同文件** 数；供 repo map 引用度排序。
    pub fn symbol_ref_file_counts(&self, ws: &str) -> AgentResult<HashMap<String, u32>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT symbol_key, COUNT(DISTINCT path) FROM index_symbol_mentions
                 WHERE workspace_root = ?1 GROUP BY symbol_key",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![ws], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as u32))
            })
            .map_err(db_err)?;
        let mut out = HashMap::new();
        for r in rows {
            let (k, n) = r.map_err(db_err)?;
            out.insert(k, n);
        }
        Ok(out)
    }

    // ---- 向量 ------------------------------------------------------------------

    /// 尚无该模型向量的块；返回 `(chunk_id, 索引文本)`。
    pub fn chunks_missing_embeddings(
        &self,
        ws: &str,
        model: &str,
        limit: usize,
    ) -> AgentResult<Vec<(i64, String)>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT c.chunk_id, c.path, c.symbol, c.text FROM index_chunks c
                 LEFT JOIN index_embeddings e ON e.chunk_id = c.chunk_id AND e.model = ?2
                 WHERE c.workspace_root = ?1 AND e.chunk_id IS NULL LIMIT ?3",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![ws, model, limit as i64], |r| {
                let path: String = r.get(1)?;
                let symbol: Option<String> = r.get(2)?;
                let text: String = r.get(3)?;
                Ok((
                    r.get::<_, i64>(0)?,
                    embedding_input(&path, symbol.as_deref(), &text),
                ))
            })
            .map_err(db_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(db_err)
    }

    pub fn store_embeddings(
        &mut self,
        ws: &str,
        model: &str,
        vectors: &[(i64, Vec<f32>)],
    ) -> AgentResult<()> {
        let tx = self.conn.transaction().map_err(db_err)?;
        {
            let mut stmt = tx
                .prepare("INSERT OR REPLACE INTO index_embeddings (chunk_id, workspace_root, model, dim, vector) VALUES (?1, ?2, ?3, ?4, ?5)")
                .map_err(db_err)?;
            for (id, v) in vectors {
                stmt.execute(params![id, ws, model, v.len() as i64, encode_f32(v)])
                    .map_err(db_err)?;
            }
        }
        tx.commit().map_err(db_err)
    }

    /// 该 workspace 全部向量（暴力检索）；P1 规模（≤ 数万块）内一次加载可接受。
    pub fn all_embeddings(&self, ws: &str, model: &str) -> AgentResult<Vec<(i64, Vec<f32>)>> {
        let mut stmt = self
            .conn
            .prepare("SELECT chunk_id, vector FROM index_embeddings WHERE workspace_root = ?1 AND model = ?2")
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![ws, model], |r| {
                Ok((r.get::<_, i64>(0)?, decode_f32(&r.get::<_, Vec<u8>>(1)?)))
            })
            .map_err(db_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(db_err)
    }
}

/// 向量输入带上路径与符号名：让嵌入模型知道块的位置语义。
fn embedding_input(path: &str, symbol: Option<&str>, text: &str) -> String {
    match symbol {
        Some(s) => format!("{path} :: {s}\n{text}"),
        None => format!("{path}\n{text}"),
    }
}

fn delete_file_rows(tx: &rusqlite::Transaction<'_>, ws: &str, path: &str) -> AgentResult<()> {
    tx.execute(
        "DELETE FROM index_postings WHERE chunk_id IN (SELECT chunk_id FROM index_chunks WHERE workspace_root = ?1 AND path = ?2)",
        params![ws, path],
    )
    .map_err(db_err)?;
    tx.execute(
        "DELETE FROM index_embeddings WHERE chunk_id IN (SELECT chunk_id FROM index_chunks WHERE workspace_root = ?1 AND path = ?2)",
        params![ws, path],
    )
    .map_err(db_err)?;
    tx.execute(
        "DELETE FROM index_symbol_mentions WHERE workspace_root = ?1 AND path = ?2",
        params![ws, path],
    )
    .map_err(db_err)?;
    for table in ["index_chunks", "index_symbols", "index_files"] {
        tx.execute(
            &format!("DELETE FROM {table} WHERE workspace_root = ?1 AND path = ?2"),
            params![ws, path],
        )
        .map_err(db_err)?;
    }
    Ok(())
}

pub fn encode_f32(v: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(v.len() * 4);
    for x in v {
        out.extend_from_slice(&x.to_le_bytes());
    }
    out
}

pub fn decode_f32(b: &[u8]) -> Vec<f32> {
    b.chunks_exact(4)
        .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chunk::ChunkKind;

    fn chunk(path: &str, symbol: Option<&str>, text: &str) -> Chunk {
        Chunk {
            path: path.into(),
            start_line: 1,
            end_line: 3,
            kind: ChunkKind::Function,
            symbol: symbol.map(str::to_string),
            text: text.into(),
        }
    }

    fn meta(path: &str) -> FileMeta {
        FileMeta {
            path: path.into(),
            mtime_ms: 1,
            size: 10,
            content_hash: "h".into(),
            git_blob_id: String::new(),
        }
    }

    #[test]
    fn bm25_ranks_rarer_terms_higher_and_replace_is_clean() {
        let mut db = IndexDb::open_in_memory().unwrap();
        db.replace_file(
            "/ws",
            &meta("a.rs"),
            "rust",
            &[
                chunk(
                    "a.rs",
                    Some("parse_header"),
                    "fn parse_header() { tokenize(); }",
                ),
                chunk(
                    "a.rs",
                    Some("other"),
                    "fn other() { tokenize(); tokenize(); }",
                ),
            ],
            &[],
            0,
        )
        .unwrap();
        db.replace_file(
            "/ws",
            &meta("b.rs"),
            "rust",
            &[chunk("b.rs", None, "unrelated content about widgets")],
            &[],
            0,
        )
        .unwrap();
        let hits = db
            .search_bm25("/ws", &crate::tokenize::tokenize("parse header"), 10)
            .unwrap();
        let rows = db
            .load_chunks(&hits.iter().map(|h| h.0).collect::<Vec<_>>())
            .unwrap();
        assert_eq!(rows[&hits[0].0].symbol.as_deref(), Some("parse_header"));
        assert!(
            hits.len() == 1,
            "only the defining chunk mentions parse/header: {hits:?}"
        );

        // 重新索引 a.rs 后旧块与倒排必须消失。
        db.replace_file(
            "/ws",
            &meta("a.rs"),
            "rust",
            &[chunk("a.rs", None, "nothing")],
            &[],
            0,
        )
        .unwrap();
        let hits = db
            .search_bm25("/ws", &crate::tokenize::tokenize("parse header"), 10)
            .unwrap();
        assert!(hits.is_empty());
        let stray: i64 = db
            .conn
            .query_row(
                "SELECT COUNT(*) FROM index_postings p LEFT JOIN index_chunks c ON c.chunk_id = p.chunk_id WHERE c.chunk_id IS NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stray, 0);
    }

    #[test]
    fn workspaces_are_isolated_and_symbols_searchable() {
        let mut db = IndexDb::open_in_memory().unwrap();
        let sym = Symbol {
            name: "Foo::bar".into(),
            kind: "method".into(),
            start_line: 2,
            end_line: 4,
            signature: "fn bar()".into(),
        };
        db.replace_file(
            "/a",
            &meta("x.rs"),
            "rust",
            &[chunk("x.rs", None, "alpha")],
            &[sym],
            0,
        )
        .unwrap();
        db.replace_file(
            "/b",
            &meta("x.rs"),
            "rust",
            &[chunk("x.rs", None, "alpha")],
            &[],
            0,
        )
        .unwrap();
        assert_eq!(
            db.search_bm25("/a", &["alpha".into()], 10).unwrap().len(),
            1
        );
        assert_eq!(db.find_symbols("/a", "bar", 10).unwrap().len(), 1);
        assert_eq!(db.find_symbols("/a", "FOO::BAR", 10).unwrap().len(), 1);
        assert!(db.find_symbols("/b", "bar", 10).unwrap().is_empty());
        db.delete_workspace("/a").unwrap();
        assert!(db
            .search_bm25("/a", &["alpha".into()], 10)
            .unwrap()
            .is_empty());
        assert_eq!(
            db.search_bm25("/b", &["alpha".into()], 10).unwrap().len(),
            1
        );
    }

    #[test]
    fn f32_roundtrip() {
        let v = vec![0.5f32, -1.25, 3.0];
        assert_eq!(decode_f32(&encode_f32(&v)), v);
    }
}
