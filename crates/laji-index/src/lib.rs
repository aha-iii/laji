//! # laji-index
//!
//! 代码索引：tree-sitter 分块 → 词法倒排（BM25）+ 符号表 + 可选向量 → SQLite（`index.db`）。
//! 为上下文引擎提供 `codebase_search` / `find_symbol` / repo map 三类能力。
//!
//! | 模块 | 职责 |
//! |------|------|
//! | [`chunk`] | 语言检测、tree-sitter 定义切块、窗口回退、符号提取 |
//! | [`tokenize`] | 标识符感知 token 化（camelCase / snake_case、停用词） |
//! | [`db`] | `index.db` DML；DDL 来自 `laji-store::INDEX_MIGRATIONS` |
//! | [`search`] | BM25 / 向量结果的 RRF 融合、余弦 top-k |
//! | [`repo_map`] | 预算内的仓库骨架渲染 |
//! | [`embeddings`] | `EmbeddingProvider` 接口与 OpenAI 兼容实现（默认关闭） |
//! | [`Indexer`] | 对外服务：增量索引、检索、状态；后台任务与并发控制 |
//!
//! ## 边界
//!
//! - 只依赖 `core` 与 `store`（DDL 所有权）；**不得**依赖 `tools` / `runtime`。
//! - 遍历规则与 `laji-tools::walk` 一致（尊重 `.gitignore`，跳过 `.git` / `target` /
//!   `node_modules`），保证「索引里有的」与「工具能看到的」范围相同。
//! - 索引是派生数据：任何损坏都可以 `rebuild` 恢复，因此写入失败只影响单文件并记日志。

pub mod ann;
pub mod chunk;
pub mod db;
pub mod embeddings;
pub mod git;
pub mod graph;
pub mod lsp_batch;
pub mod lsp_warm;
pub mod refs;
pub mod repo_map;
pub mod search;
pub mod tokenize;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ignore::WalkBuilder;
use laji_core::{AgentError, AgentResult};
use notify::{RecursiveMode, Watcher};
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, Debouncer};
use tracing::{debug, info, warn};

use crate::ann::{AnnIndex, ANN_MIN_VECTORS};

pub use chunk::{Chunk, ChunkConfig, ChunkKind, Language, Symbol};
pub use db::{SymbolRefRow, SymbolRow, WorkspaceMeta};
pub use embeddings::{
    build_embedding_provider, EmbeddingProvider, NoopEmbedding, OllamaEmbedding,
    OpenAiCompatibleEmbedding,
};
pub use search::SearchHit;

/// 与 `laji-tools::walk::ALWAYS_SKIP` 相同：即使未被 .gitignore 覆盖也不索引。
const ALWAYS_SKIP: &[&str] = &[".git", "node_modules", "target", ".laji", ".nerve"];

/// 每处理多少个文件打一条进度日志。
const PROGRESS_LOG_EVERY: usize = 200;

/// `index.db` 互斥锁的**有界等待**上限。
///
/// 超过即返回 `Store` 错误让调用方降级，**绝不无限等待**：这把锁背后可能是 5 GB 级
/// 数据库上的批量写入，无界等待发生在 async worker 上就是 daemon 静默挂死。
const DB_LOCK_WAIT: Duration = Duration::from_secs(2);

/// 有界等待的轮询间隔（`std::sync::Mutex` 没有超时锁，只能 try_lock + 退避）。
const DB_LOCK_POLL: Duration = Duration::from_millis(2);

/// `status()` 快照的生存时间：期间的热路径查询零锁。
const STATUS_CACHE_TTL: Duration = Duration::from_secs(3);

/// 索引参数；来源 `config.toml [index]`。
#[derive(Debug, Clone)]
pub struct IndexConfig {
    /// 单 workspace 最多索引的文件数；超出的按遍历顺序丢弃并在状态里标记 `truncated`。
    pub max_files: usize,
    /// 超过此大小（字节）的文件不索引。
    pub max_file_bytes: u64,
    pub chunk: ChunkConfig,
    /// 是否生成向量；`false` 时只有词法检索。
    pub embeddings: bool,
    /// 向量批大小（每次 HTTP 请求的块数）。
    pub embedding_batch: usize,
    /// 文件变更后自动增量索引（debounce）；关闭则仅 Run / 工具触发。
    pub watch: bool,
    /// 向量数 ≥ [`ANN_MIN_VECTORS`] 时用 USearch HNSW；否则暴力余弦。
    pub use_ann: bool,
    /// 索引完成后经 IDE 桥预热 LSP references 的符号数；0 = 关闭。
    pub lsp_warm_max_symbols: usize,
    /// IDE 桥不可用时 spawn batch language server 预热 references。
    pub lsp_batch: bool,
}

impl Default for IndexConfig {
    fn default() -> Self {
        Self {
            max_files: 20_000,
            max_file_bytes: 1024 * 1024,
            chunk: ChunkConfig::default(),
            embeddings: false,
            embedding_batch: 64,
            watch: true,
            use_ann: true,
            lsp_warm_max_symbols: 0,
            lsp_batch: true,
        }
    }
}

/// 一次 `ensure_indexed` 的结果。
#[derive(Debug, Clone, Default)]
pub struct IndexReport {
    pub files_seen: usize,
    pub files_indexed: usize,
    pub files_removed: usize,
    pub files_skipped: usize,
    /// 命中 `max_files` 上限，索引不完整。
    pub truncated: bool,
    pub duration_ms: u64,
    pub meta: WorkspaceMeta,
}

/// `IndexStatus` RPC 返回的快照。
#[derive(Debug, Clone, Default)]
pub struct IndexStatus {
    pub workspace_root: String,
    /// 曾成功完成过至少一次索引。
    pub indexed: bool,
    pub indexing: bool,
    pub progress_done: usize,
    pub progress_total: usize,
    pub truncated: bool,
    pub meta: WorkspaceMeta,
}

#[derive(Default)]
struct JobProgress {
    done: AtomicUsize,
    total: AtomicUsize,
}

struct Inner {
    db: Mutex<db::IndexDb>,
    config: IndexConfig,
    embedder: Option<Arc<dyn EmbeddingProvider>>,
    /// 正在进行的索引任务（按 workspace）。
    jobs: Mutex<HashMap<PathBuf, Arc<JobProgress>>>,
    /// 命中 `max_files` 的 workspace；进程内状态，重启后由下一次索引重算。
    truncated: Mutex<HashMap<PathBuf, bool>>,
    /// 同一 workspace 的索引串行化；不同 workspace 可并发（DB 锁粒度为语句）。
    ws_locks: tokio::sync::Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>,
    /// 文件 watcher debouncer；持有即保持 notify 订阅存活。
    watchers: Mutex<HashMap<PathBuf, Debouncer<notify::RecommendedWatcher>>>,
    /// `status()` 的快照缓存。
    ///
    /// 为什么必须有：`is_indexed` / `is_indexing` 在每一轮上下文装配里都会被问到，
    /// 而它们的实现要去碰 `index.db` 的互斥锁。一旦有后台索引批量写入（或任何长事务）
    /// 持有该锁，这个纯查询就会在 async worker 上无限等待 —— 超时、取消、看门狗全部
    /// 失效，Run 静默挂死。缓存把热路径变成零锁读；缓存未命中时也只做**有界等待**的
    /// 实时读，并允许降级到上一份快照。
    status_cache: Mutex<HashMap<PathBuf, (IndexStatus, Instant)>>,
}

/// 索引服务；`Clone` 共享同一底层连接。
#[derive(Clone)]
pub struct Indexer {
    inner: Arc<Inner>,
}

impl Indexer {
    /// 打开（或创建）`index.db`。`embedder` 为 `None` 或 `config.embeddings=false` 时不生成向量。
    pub fn open(
        db_path: &Path,
        config: IndexConfig,
        embedder: Option<Arc<dyn EmbeddingProvider>>,
    ) -> AgentResult<Self> {
        Ok(Self::from_db(db::IndexDb::open(db_path)?, config, embedder))
    }

    pub fn open_in_memory(
        config: IndexConfig,
        embedder: Option<Arc<dyn EmbeddingProvider>>,
    ) -> AgentResult<Self> {
        Ok(Self::from_db(
            db::IndexDb::open_in_memory()?,
            config,
            embedder,
        ))
    }

    fn from_db(
        db: db::IndexDb,
        config: IndexConfig,
        embedder: Option<Arc<dyn EmbeddingProvider>>,
    ) -> Self {
        let embedder = if config.embeddings { embedder } else { None };
        Self {
            inner: Arc::new(Inner {
                db: Mutex::new(db),
                config,
                embedder,
                jobs: Mutex::new(HashMap::new()),
                truncated: Mutex::new(HashMap::new()),
                ws_locks: tokio::sync::Mutex::new(HashMap::new()),
                watchers: Mutex::new(HashMap::new()),
                status_cache: Mutex::new(HashMap::new()),
            }),
        }
    }

    pub fn config(&self) -> &IndexConfig {
        &self.inner.config
    }

    /// 增量索引：扫描 workspace，只重建变更 / 新增文件，删除已消失文件。
    /// 同一 workspace 的并发调用串行执行；第二个调用会看到几乎空的增量。
    pub async fn ensure_indexed(&self, workspace: &Path) -> AgentResult<IndexReport> {
        let ws = workspace.to_path_buf();
        let lock = self.ws_lock(&ws).await;
        let _guard = lock.lock().await;

        let progress = Arc::new(JobProgress::default());
        self.inner
            .jobs
            .lock()
            .map_err(|_| AgentError::Other("index jobs mutex poisoned".into()))?
            .insert(ws.clone(), progress.clone());

        let inner = self.inner.clone();
        let ws2 = ws.clone();
        let result = tokio::task::spawn_blocking(move || index_workspace(&inner, &ws2, &progress))
            .await
            .map_err(|e| AgentError::Other(format!("index task panicked: {e}")))?;

        if let Ok(mut jobs) = self.inner.jobs.lock() {
            jobs.remove(&ws);
        }
        let mut report = result?;
        // 索引变了：作废 status 快照，让下一次查询读到新状态。
        self.invalidate_status(&ws);
        if let Some(embedder) = &self.inner.embedder {
            if let Err(e) = self.embed_missing(&ws, embedder.as_ref()).await {
                warn!(workspace = %ws.display(), error = %e, "embedding pass failed; lexical index remains usable");
            }
            report.meta.embedding_count = self
                .with_db_async("index.embedding_count", Duration::from_secs(10), {
                    let key = ws_key(&ws);
                    move |db: &mut db::IndexDb| db.workspace_meta(&key)
                })
                .await?
                .map(|m| m.embedding_count)
                .unwrap_or(0);
        }
        self.maybe_start_watcher(&ws);
        let warm_max = self.inner.config.lsp_warm_max_symbols;
        if warm_max > 0 {
            let symbols = self
                .with_db_async("index.all_symbols", Duration::from_secs(30), {
                    let key = ws_key(&ws);
                    move |db: &mut db::IndexDb| db.all_symbols(&key)
                })
                .await?;
            let this = self.clone();
            let ws_warm = ws.clone();
            let batch = self.inner.config.lsp_batch;
            let _ = tokio::task::spawn_blocking(move || {
                lsp_warm::warm_lsp_cache(&this, &ws_warm, &symbols, warm_max, batch);
            })
            .await;
        }
        Ok(report)
    }

    /// 后台触发一次增量索引；错误只记日志。daemon `CreateRun` 用它避免阻塞。
    pub fn spawn_ensure_indexed(&self, workspace: PathBuf) {
        let this = self.clone();
        tokio::spawn(async move {
            match this.ensure_indexed(&workspace).await {
                Ok(r) if r.files_indexed > 0 || r.files_removed > 0 => info!(
                    workspace = %workspace.display(),
                    indexed = r.files_indexed,
                    removed = r.files_removed,
                    files = r.meta.file_count,
                    chunks = r.meta.chunk_count,
                    ms = r.duration_ms,
                    "index updated"
                ),
                Ok(_) => debug!(workspace = %workspace.display(), "index up to date"),
                Err(e) => {
                    warn!(workspace = %workspace.display(), error = %e, "background index failed")
                }
            }
        });
    }

    /// 清空并重建。
    pub async fn rebuild(&self, workspace: &Path) -> AgentResult<IndexReport> {
        let key = ws_key(workspace);
        self.with_db_async(
            "index.delete_workspace",
            Duration::from_secs(30),
            move |db| db.delete_workspace(&key),
        )
        .await?;
        self.invalidate_status(workspace);
        self.ensure_indexed(workspace).await
    }

    /// 索引状态快照。
    ///
    /// 热路径语义（**不允许无限等待**）：
    /// 1. 缓存命中（`STATUS_CACHE_TTL` 内）→ 直接返回，不碰 `index.db` 锁；
    /// 2. 缓存未命中 → `with_db` 的有界实时读（最多 `DB_LOCK_WAIT`）；
    /// 3. 实时读失败（锁被长事务占用 / db 出错）→ **降级**：返回上一份（可能过期的）
    ///    快照，连快照都没有才返回保守空快照。
    ///
    /// `indexing` / `progress_*` / `truncated` 来自进程内 map，永远可得，因此即使降级
    /// 也能正确告诉调用方「后台正在扫」。
    pub fn status(&self, workspace: &Path) -> AgentResult<IndexStatus> {
        let key = ws_key(workspace);
        let live = |indexed: bool, meta: WorkspaceMeta| IndexStatus {
            workspace_root: key.clone(),
            indexed,
            indexing: false,
            progress_done: 0,
            progress_total: 0,
            truncated: false,
            meta,
        };

        if let Some(cached) = self.cached_status(workspace, STATUS_CACHE_TTL) {
            return Ok(self.fill_runtime_fields(cached, workspace));
        }

        match self.with_db(|db| db.workspace_meta(&key)) {
            Ok(meta) => {
                let snapshot = live(meta.is_some(), meta.unwrap_or_default());
                self.store_status_cache(workspace, &snapshot);
                Ok(self.fill_runtime_fields(snapshot, workspace))
            }
            Err(e) => {
                if let Some(stale) = self.cached_status(workspace, Duration::ZERO) {
                    warn!(
                        workspace = %workspace.display(),
                        error = %e,
                        "index status read failed; serving last snapshot"
                    );
                    return Ok(self.fill_runtime_fields(stale, workspace));
                }
                warn!(
                    workspace = %workspace.display(),
                    error = %e,
                    "index status read failed; reporting not indexed"
                );
                Ok(self.fill_runtime_fields(live(false, WorkspaceMeta::default()), workspace))
            }
        }
    }

    /// 缓存命中（`ttl == Duration::ZERO` 表示「任意年龄」）。
    fn cached_status(&self, workspace: &Path, ttl: Duration) -> Option<IndexStatus> {
        let guard = self.inner.status_cache.lock().ok()?;
        let (snapshot, at) = guard.get(workspace)?;
        if !ttl.is_zero() && at.elapsed() > ttl {
            return None;
        }
        Some(snapshot.clone())
    }

    fn store_status_cache(&self, workspace: &Path, snapshot: &IndexStatus) {
        if let Ok(mut guard) = self.inner.status_cache.lock() {
            guard.insert(workspace.to_path_buf(), (snapshot.clone(), Instant::now()));
        }
    }

    /// 丢弃缓存，下次 `status()` 走实时读。索引刚完成 / 刚清空时调用。
    pub fn invalidate_status(&self, workspace: &Path) {
        if let Ok(mut guard) = self.inner.status_cache.lock() {
            guard.remove(workspace);
        }
    }

    /// 强制实时读一次状态并刷新缓存（跳过缓存读取）。
    ///
    /// 给「必须拿到当下真相」的轮询场景用 —— 例如冷启动等待建索引完成：
    /// 直接 poll [`Self::status`] 可能连续命中未索引的旧快照。
    pub fn refresh_status(&self, workspace: &Path) -> AgentResult<IndexStatus> {
        self.invalidate_status(workspace);
        self.status(workspace)
    }

    /// 叠加进程内实时字段（jobs / truncated）——这些从不来自 db，降级时也可得。
    fn fill_runtime_fields(&self, mut status: IndexStatus, workspace: &Path) -> IndexStatus {
        let job = self
            .inner
            .jobs
            .lock()
            .ok()
            .and_then(|j| j.get(workspace).cloned());
        status.indexing = job.is_some();
        status.progress_done = job
            .as_ref()
            .map(|j| j.done.load(Ordering::Relaxed))
            .unwrap_or(0);
        status.progress_total = job
            .as_ref()
            .map(|j| j.total.load(Ordering::Relaxed))
            .unwrap_or(0);
        status.truncated = self
            .inner
            .truncated
            .lock()
            .ok()
            .and_then(|t| t.get(workspace).copied())
            .unwrap_or(false);
        status
    }

    /// 是否已有可用索引（至少完成过一次）。
    pub fn is_indexed(&self, workspace: &Path) -> bool {
        self.status(workspace).map(|s| s.indexed).unwrap_or(false)
    }

    /// 是否正在对该 workspace 做增量扫描（`indexing` 期间检索结果不完整，调用方应降级）。
    pub fn is_indexing(&self, workspace: &Path) -> bool {
        self.status(workspace).map(|s| s.indexing).unwrap_or(false)
    }

    /// 混合检索：BM25（+ 向量 RRF）；`path_glob` 为相对路径 glob（`src/**/*.rs`、`*.py`）。
    pub async fn search(
        &self,
        workspace: &Path,
        query: &str,
        k: usize,
        path_glob: Option<&str>,
    ) -> AgentResult<Vec<SearchHit>> {
        let key = ws_key(workspace);
        let terms = tokenize::tokenize(query);
        if terms.is_empty() {
            return Ok(Vec::new());
        }
        let glob = match path_glob {
            Some(g) if !g.trim().is_empty() => {
                let pat = if g.contains('/') {
                    g.to_string()
                } else {
                    format!("**/{g}")
                };
                Some(
                    globset::GlobBuilder::new(&pat)
                        .literal_separator(true)
                        .build()
                        .map_err(|e| AgentError::Tool(format!("invalid path_glob {g:?}: {e}")))?
                        .compile_matcher(),
                )
            }
            _ => None,
        };
        // glob 过滤在候选之后进行，因此多取一些候选。
        let candidates = (k.max(1) * 4).max(50);

        let query_vec = match &self.inner.embedder {
            Some(e) => match e.embed(&[query.to_string()]).await {
                Ok(mut v) if !v.is_empty() => Some(v.remove(0)),
                Ok(_) => None,
                Err(err) => {
                    warn!(error = %err, "query embedding failed; falling back to lexical search");
                    None
                }
            },
            None => None,
        };
        let model = self
            .inner
            .embedder
            .as_ref()
            .map(|e| e.model_id().to_string());

        // 排序 + 取块 + 命中组装**全部在同一个 blocking 闭包里完成**：只拿一次 db 锁，
        // 且没有任何一步落在 async worker 上（历史 bug：尾段 `load_chunks` 单独
        // `with_db` 跑在 worker 上，锁被长事务占住就钉死整个 Run）。
        let inner = self.inner.clone();
        let key2 = key.clone();
        let hits = tokio::task::spawn_blocking(move || -> AgentResult<Vec<SearchHit>> {
            let db = inner
                .db
                .lock()
                .map_err(|_| AgentError::Store("index db mutex poisoned".into()))?;
            let lexical = db.search_bm25(&key2, &terms, candidates)?;
            let ranked: Vec<(i64, f64)> = match (query_vec, model) {
                (Some(q), Some(m)) => {
                    let all = db.all_embeddings(&key2, &m)?;
                    let merkle = db.workspace_merkle(&key2)?.unwrap_or_default();
                    let semantic = if inner.config.use_ann && all.len() >= ANN_MIN_VECTORS {
                        semantic_ann_search(&db, &key2, &m, &merkle, &q, &all, candidates)
                            .unwrap_or_else(|e| {
                                warn!(error = %e, "ann search failed; brute force fallback");
                                search::top_k_cosine(&q, &all, candidates)
                            })
                    } else {
                        search::top_k_cosine(&q, &all, candidates)
                    };
                    search::rrf_fuse(&[lexical, semantic])
                }
                _ => lexical,
            };

            let ids: Vec<i64> = ranked.iter().map(|r| r.0).collect();
            let rows = db.load_chunks(&ids)?;
            let mut hits = Vec::new();
            for (id, score) in ranked {
                let Some(row) = rows.get(&id) else { continue };
                if let Some(g) = &glob {
                    if !g.is_match(&row.path) {
                        continue;
                    }
                }
                hits.push(SearchHit {
                    path: row.path.clone(),
                    start_line: row.start_line,
                    end_line: row.end_line,
                    kind: ChunkKind::parse(&row.kind),
                    symbol: row.symbol.clone(),
                    score,
                    text: row.text.clone(),
                });
                if hits.len() >= k {
                    break;
                }
            }
            Ok(hits)
        })
        .await
        .map_err(|e| AgentError::Other(format!("search task panicked: {e}")))??;

        Ok(hits)
    }

    /// 多 query 检索：每条 query 独立 search，按 `(path, start_line)` 去重保留最高分。
    pub async fn search_multi(
        &self,
        workspace: &Path,
        queries: &[String],
        k: usize,
        path_glob: Option<&str>,
    ) -> AgentResult<Vec<SearchHit>> {
        use std::collections::HashMap;

        if queries.is_empty() {
            return Ok(Vec::new());
        }
        if queries.len() == 1 {
            return self.search(workspace, &queries[0], k, path_glob).await;
        }
        let per_q = (k * 2).max(8);
        let mut merged: HashMap<(String, u32), SearchHit> = HashMap::new();
        for q in queries {
            let t = q.trim();
            if t.is_empty() {
                continue;
            }
            let hits = self.search(workspace, t, per_q, path_glob).await?;
            for h in hits {
                let key = (h.path.clone(), h.start_line);
                merged
                    .entry(key)
                    .and_modify(|e| {
                        if h.score > e.score {
                            *e = h.clone();
                        }
                    })
                    .or_insert(h);
            }
        }
        let mut out: Vec<SearchHit> = merged.into_values().collect();
        out.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(a.path.cmp(&b.path))
                .then(a.start_line.cmp(&b.start_line))
        });
        out.truncate(k);
        Ok(out)
    }

    pub fn find_symbol(
        &self,
        workspace: &Path,
        name: &str,
        limit: usize,
    ) -> AgentResult<Vec<SymbolRow>> {
        let key = ws_key(workspace);
        self.with_db(|db| db.find_symbols(&key, name.trim(), limit))
    }

    /// 词法级跨文件引用（`index_symbol_mentions`）；精确引用仍优先 `builtin:lsp_symbol`。
    pub fn find_references(
        &self,
        workspace: &Path,
        name: &str,
        limit: usize,
    ) -> AgentResult<Vec<SymbolRefRow>> {
        let key = ws_key(workspace);
        self.with_db(|db| db.find_references(&key, name.trim(), limit))
    }

    /// 持久化 IDE 桥 / batch LSP 的 definition|references 结果，供离线 `find_references`。
    pub fn store_lsp_cache(
        &self,
        workspace: &Path,
        anchor_path: &str,
        anchor_line: u32,
        anchor_column: u32,
        query_kind: &str,
        symbol_name: &str,
        locations: &[(String, u32, u32)],
    ) -> AgentResult<()> {
        let key = ws_key(workspace);
        let now = now_ms();
        self.with_db(|db| {
            db.store_lsp_locations(
                &key,
                anchor_path,
                anchor_line,
                anchor_column,
                query_kind,
                symbol_name,
                locations,
                now,
            )
        })
    }

    pub fn symbols_for_file(
        &self,
        workspace: &Path,
        rel_path: &str,
    ) -> AgentResult<Vec<SymbolRow>> {
        let key = ws_key(workspace);
        self.with_db(|db| db.symbols_for_file(&key, rel_path))
    }

    /// 预算内的仓库骨架；未索引返回空串。`budget_chars` ≈ tokens × 4。
    pub fn repo_map(
        &self,
        workspace: &Path,
        budget_chars: usize,
        hint_keywords: &[String],
    ) -> AgentResult<String> {
        self.repo_map_with_seeds(workspace, budget_chars, hint_keywords, &[])
    }

    /// 带 seed 路径加权的 repo map（personalized）。
    pub fn repo_map_with_seeds(
        &self,
        workspace: &Path,
        budget_chars: usize,
        hint_keywords: &[String],
        seed_paths: &[String],
    ) -> AgentResult<String> {
        let key = ws_key(workspace);
        self.with_db(|db| {
            let files = db.all_file_paths(&key)?;
            if files.is_empty() {
                return Ok(String::new());
            }
            let symbols = db.all_symbols(&key)?;
            let mut names: Vec<String> = symbols
                .iter()
                .map(|s| {
                    s.name
                        .rsplit(['.', ':'])
                        .next()
                        .unwrap_or(&s.name)
                        .to_lowercase()
                })
                .collect();
            names.sort();
            names.dedup();
            let ref_counts = db.symbol_ref_file_counts(&key)?;
            let refs = if ref_counts.is_empty() {
                db.term_file_counts(&key, &names)?
            } else {
                ref_counts
            };
            Ok(repo_map::render(
                &symbols,
                &files,
                &refs,
                hint_keywords,
                seed_paths,
                budget_chars,
            ))
        })
    }

    /// `@Folder` 目录骨架；未索引或目录下无文件时返回说明性文本。
    pub fn folder_map(
        &self,
        workspace: &Path,
        folder: &str,
        budget_chars: usize,
    ) -> AgentResult<String> {
        let key = ws_key(workspace);
        self.with_db(|db| {
            let files = db.all_file_paths(&key)?;
            let symbols = db.all_symbols(&key)?;
            Ok(repo_map::render_folder(
                &symbols,
                &files,
                folder,
                budget_chars,
            ))
        })
    }

    fn maybe_start_watcher(&self, workspace: &Path) {
        if !self.inner.config.watch {
            return;
        }
        let ws = workspace.to_path_buf();
        let mut watchers = match self.inner.watchers.lock() {
            Ok(w) => w,
            Err(_) => return,
        };
        if watchers.contains_key(&ws) {
            return;
        }
        let this = self.clone();
        let ws2 = ws.clone();
        let handle = tokio::runtime::Handle::current();
        let mut debouncer = match new_debouncer(
            Duration::from_millis(800),
            move |res: DebounceEventResult| {
                if res.is_err() {
                    return;
                }
                let idx = this.clone();
                let path = ws2.clone();
                handle.spawn(async move {
                    match idx.ensure_indexed(&path).await {
                        Ok(r) if r.files_indexed > 0 || r.files_removed > 0 => {
                            debug!(
                                workspace = %path.display(),
                                indexed = r.files_indexed,
                                removed = r.files_removed,
                                "watch-triggered index update"
                            );
                        }
                        Ok(_) => {}
                        Err(e) => {
                            warn!(workspace = %path.display(), error = %e, "watch-triggered index failed")
                        }
                    }
                });
            },
        ) {
            Ok(d) => d,
            Err(e) => {
                warn!(workspace = %ws.display(), error = %e, "file watcher unavailable");
                return;
            }
        };
        if let Err(e) = debouncer.watcher().watch(&ws, RecursiveMode::Recursive) {
            warn!(workspace = %ws.display(), error = %e, "file watcher subscribe failed");
            return;
        }
        info!(workspace = %ws.display(), "index file watcher started");
        watchers.insert(ws, debouncer);
    }

    async fn ws_lock(&self, ws: &Path) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.inner.ws_locks.lock().await;
        locks
            .entry(ws.to_path_buf())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    /// 拿 `index.db` 做一次同步读写的**唯一**入口。
    ///
    /// 锁等待是有界的（[`DB_LOCK_WAIT`]）：拿不到就返回错误让调用方降级。
    /// 注意本函数本身是同步的 —— 从 async 上下文调用它必须包在
    /// `laji_core::blocking::run_within` 里，否则有界等待会变成 worker 上的阻塞。
    fn with_db<T>(&self, f: impl FnOnce(&mut db::IndexDb) -> AgentResult<T>) -> AgentResult<T> {
        self.with_db_within(DB_LOCK_WAIT, f)
    }

    fn with_db_within<T>(
        &self,
        wait: Duration,
        f: impl FnOnce(&mut db::IndexDb) -> AgentResult<T>,
    ) -> AgentResult<T> {
        let mut db = lock_db_bounded(&self.inner, wait)?;
        f(&mut db)
    }

    /// **async 上下文访问 `index.db` 的唯一入口**：闭包跑在 blocking pool 上，
    /// 调用方只在 `limit` 内等待，超时返回 `Store` 错误（调用方降级）。
    ///
    /// 直接用 [`Self::with_db`] 会把这个有界等待变成 worker 线程上的阻塞 —— 那样
    /// tokio 的超时/取消/看门狗全都无法介入（本模块 2026-10-04 事故的根因）。
    async fn with_db_async<T, F>(
        &self,
        label: &'static str,
        limit: Duration,
        f: F,
    ) -> AgentResult<T>
    where
        T: Send + 'static,
        F: FnOnce(&mut db::IndexDb) -> AgentResult<T> + Send + 'static,
    {
        let inner = self.inner.clone();
        match laji_core::blocking::run_within(label, limit, move || {
            let mut db = lock_db_bounded(&inner, DB_LOCK_WAIT)?;
            f(&mut db)
        })
        .await
        {
            Some(r) => r,
            None => Err(AgentError::Store(format!("{label} timed out"))),
        }
    }

    /// 为缺少向量的块分批生成向量；单批失败即停止（下次索引继续补齐）。
    async fn embed_missing(&self, ws: &Path, embedder: &dyn EmbeddingProvider) -> AgentResult<()> {
        let key = ws_key(ws);
        let model = embedder.model_id().to_string();
        let batch = self.inner.config.embedding_batch.max(1);
        let mut total = 0usize;
        for _ in 0..20 {
            let pending = self
                .with_db_async(
                    "index.chunks_missing_embeddings",
                    Duration::from_secs(30),
                    {
                        let key = key.clone();
                        let model = model.clone();
                        move |db: &mut db::IndexDb| {
                            db.chunks_missing_embeddings(&key, &model, batch)
                        }
                    },
                )
                .await?;
            if pending.is_empty() {
                break;
            }
            let texts: Vec<String> = pending.iter().map(|p| p.1.clone()).collect();
            let vectors = embedder.embed(&texts).await?;
            if vectors.len() != pending.len() {
                return Err(AgentError::Model(format!(
                    "embedding provider returned {} vectors for {} inputs",
                    vectors.len(),
                    pending.len()
                )));
            }
            let rows: Vec<(i64, Vec<f32>)> = pending
                .iter()
                .map(|p| p.0)
                .zip(vectors.into_iter().map(embeddings::normalize))
                .collect();
            let added = rows.len();
            self.with_db_async("index.store_embeddings", Duration::from_secs(30), {
                let key = key.clone();
                let model = model.clone();
                move |db: &mut db::IndexDb| db.store_embeddings(&key, &model, &rows)
            })
            .await?;
            total += added;
        }
        if total > 0 {
            info!(workspace = %ws.display(), vectors = total, model, "embeddings updated");
        }
        Ok(())
    }
}

/// 有界地拿 `index.db` 锁：`std::sync::Mutex` 没有超时锁，用 try_lock + 退避实现。
/// 超过 `wait` 返回 `Store` 错误 —— 调用方必须能降级，不允许无限等待。
fn lock_db_bounded<'a>(
    inner: &'a Arc<Inner>,
    wait: Duration,
) -> AgentResult<std::sync::MutexGuard<'a, db::IndexDb>> {
    let deadline = Instant::now() + wait;
    let mut backoff = DB_LOCK_POLL;
    loop {
        match inner.db.try_lock() {
            Ok(db) => return Ok(db),
            Err(std::sync::TryLockError::Poisoned(_)) => {
                return Err(AgentError::Store("index db mutex poisoned".into()));
            }
            Err(std::sync::TryLockError::WouldBlock) => {
                if Instant::now() >= deadline {
                    return Err(AgentError::Store(format!(
                        "index db busy > {}ms (long write in progress)",
                        wait.as_millis()
                    )));
                }
                std::thread::sleep(backoff);
                backoff = (backoff * 2).min(Duration::from_millis(50));
            }
        }
    }
}

/// DB 内的 workspace 键：canonical 绝对路径的字符串形式。
fn ws_key(ws: &Path) -> String {
    ws.to_string_lossy().to_string()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 前 8 KiB 含 NUL 视为二进制（与 tools::walk::looks_binary 相同判据）。
fn looks_binary(bytes: &[u8]) -> bool {
    let probe = bytes.len().min(8 * 1024);
    bytes[..probe].contains(&0)
}

fn relative(root: &Path, path: &Path) -> String {
    laji_core::workspace::relative_to_workspace(root, path)
}

/// 收集待索引文件：git 仓库优先 `git ls-files`（大 repo 快于 ignore 遍历），否则 walk。
fn collect_index_files(ws: &Path, cfg: &IndexConfig) -> (Vec<(PathBuf, String, i64, i64)>, bool) {
    if git::head_commit(ws).is_some() {
        if let Some(rel_paths) = git::list_indexable_paths(ws) {
            if !rel_paths.is_empty() {
                let mut files = Vec::new();
                let mut truncated = false;
                for rel in rel_paths {
                    if rel.split('/').any(|seg| ALWAYS_SKIP.contains(&seg)) {
                        continue;
                    }
                    if files.len() >= cfg.max_files {
                        truncated = true;
                        break;
                    }
                    let abs = ws.join(&rel);
                    let Ok(md) = std::fs::metadata(&abs) else {
                        continue;
                    };
                    if !md.is_file() {
                        continue;
                    }
                    if md.len() > cfg.max_file_bytes {
                        continue;
                    }
                    let mtime = md
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as i64)
                        .unwrap_or(0);
                    files.push((abs, rel, mtime, md.len() as i64));
                }
                return (files, truncated);
            }
        }
    }

    let mut files: Vec<(PathBuf, String, i64, i64)> = Vec::new();
    let mut truncated = false;
    let walk = WalkBuilder::new(ws)
        .hidden(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .ignore(true)
        .parents(true)
        .follow_links(false)
        .filter_entry(|e| {
            e.file_name()
                .to_str()
                .map(|n| !ALWAYS_SKIP.contains(&n))
                .unwrap_or(true)
        })
        .build();
    for entry in walk.flatten() {
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let Ok(md) = entry.metadata() else {
            continue;
        };
        if md.len() > cfg.max_file_bytes {
            continue;
        }
        if files.len() >= cfg.max_files {
            truncated = true;
            break;
        }
        let mtime = md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let rel = relative(ws, entry.path());
        files.push((entry.into_path(), rel, mtime, md.len() as i64));
    }
    (files, truncated)
}

fn semantic_ann_search(
    db: &db::IndexDb,
    ws: &str,
    model: &str,
    merkle: &str,
    query: &[f32],
    all: &[(i64, Vec<f32>)],
    k: usize,
) -> AgentResult<Vec<(i64, f64)>> {
    let dim = query.len();
    if let Some((snap_merkle, snap_dim, _, blob)) = db.load_ann_snapshot(ws, model)? {
        if snap_merkle == merkle && snap_dim as usize == dim {
            if let Ok(ann) = AnnIndex::deserialize(dim, &blob) {
                return ann.search(query, k);
            }
        }
    }
    let ann = AnnIndex::build(dim, all)?;
    if let Ok(blob) = ann.serialize() {
        let _ = db.store_ann_snapshot(ws, model, dim as u32, all.len(), merkle, &blob);
    }
    ann.search(query, k)
}

/// 同步的完整增量流程；在 `spawn_blocking` 内运行。
fn index_workspace(inner: &Inner, ws: &Path, progress: &JobProgress) -> AgentResult<IndexReport> {
    let started = Instant::now();
    let key = ws_key(ws);
    let cfg = &inner.config;

    let (files, truncated) = collect_index_files(ws, cfg);
    progress.total.store(files.len(), Ordering::Relaxed);
    if let Ok(mut t) = inner.truncated.lock() {
        t.insert(ws.to_path_buf(), truncated);
    }

    // 2. 与库内元数据比对。
    let mut db = inner
        .db
        .lock()
        .map_err(|_| AgentError::Store("index db mutex poisoned".into()))?;
    let known = db.list_files(&key)?;
    let git_head = git::head_commit(ws);
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    let mut indexed = 0usize;
    let mut skipped = 0usize;
    let now = now_ms();

    for (i, (abs, rel, mtime, size)) in files.iter().enumerate() {
        seen.insert(rel.as_str());
        progress.done.store(i + 1, Ordering::Relaxed);
        if (i + 1) % PROGRESS_LOG_EVERY == 0 {
            info!(workspace = %ws.display(), done = i + 1, total = files.len(), "indexing");
        }
        let prev = known.get(rel.as_str());
        let git_blob = git_head
            .as_ref()
            .and_then(|_| git::blob_hash(ws, rel))
            .unwrap_or_default();
        if let Some(p) = prev {
            if !git_blob.is_empty() && p.git_blob_id == git_blob {
                let meta = db::FileMeta {
                    path: rel.clone(),
                    mtime_ms: *mtime,
                    size: *size,
                    content_hash: p.content_hash.clone(),
                    git_blob_id: git_blob.clone(),
                };
                db.touch_file(&key, &meta, now)?;
                continue;
            }
            if p.mtime_ms == *mtime && p.size == *size {
                continue;
            }
        }
        let bytes = match std::fs::read(abs) {
            Ok(b) => b,
            Err(e) => {
                debug!(path = %rel, error = %e, "skip unreadable file");
                skipped += 1;
                continue;
            }
        };
        if looks_binary(&bytes) {
            skipped += 1;
            if prev.is_some() {
                db.delete_file(&key, rel)?;
            }
            continue;
        }
        let hash = blake3::hash(&bytes).to_hex().to_string();
        let meta = db::FileMeta {
            path: rel.clone(),
            mtime_ms: *mtime,
            size: *size,
            content_hash: hash,
            git_blob_id: git_blob,
        };
        if let Some(p) = prev {
            if p.content_hash == meta.content_hash {
                db.touch_file(&key, &meta, now)?;
                continue;
            }
        }
        let text = String::from_utf8_lossy(&bytes);
        let lang = chunk::detect_language(Path::new(rel));
        let (chunks, symbols) = chunk::chunk_file(rel, &text, lang, &cfg.chunk);
        if let Err(e) = db.replace_file(&key, &meta, lang.as_str(), &chunks, &symbols, now) {
            // 单文件失败不中断整次索引；下次扫描会重试（元数据未写入）。
            warn!(path = %rel, error = %e, "index file failed");
            skipped += 1;
            continue;
        }
        indexed += 1;
    }

    // 3. 删除已消失的文件。
    let mut removed = 0usize;
    for path in known.keys() {
        if !seen.contains(path.as_str()) {
            db.delete_file(&key, path)?;
            removed += 1;
        }
    }

    let duration_ms = started.elapsed().as_millis() as u64;
    let hashes = db.file_content_hashes(&key)?;
    let merkle = git::merkle_root(&hashes);
    let git_head_str = git_head.unwrap_or_default();
    if let Err(e) = graph::rebuild_symbol_edges(&mut db, &key) {
        warn!(workspace = %ws.display(), error = %e, "symbol graph rebuild failed");
    }
    let meta = db.refresh_workspace_meta(&key, now, duration_ms as i64, &merkle, &git_head_str)?;
    Ok(IndexReport {
        files_seen: files.len(),
        files_indexed: indexed,
        files_removed: removed,
        files_skipped: skipped,
        truncated,
        duration_ms,
        meta,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ws() -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        // `ignore` 只在 git 仓库内应用 .gitignore（与 tools::walk 一致）。
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(
            root.join("src/lib.rs"),
            "pub struct ContextBudget { pub rules_chars: usize }\n\npub fn allocate_budget(b: &ContextBudget) -> usize { b.rules_chars }\n",
        )
        .unwrap();
        std::fs::write(
            root.join("src/other.rs"),
            "use crate::ContextBudget;\n\npub fn unrelated_widget() {}\n",
        )
        .unwrap();
        std::fs::write(
            root.join("notes.md"),
            "# Notes\nnothing about budgets here\n",
        )
        .unwrap();
        std::fs::write(root.join(".gitignore"), "ignored.rs\n").unwrap();
        std::fs::write(root.join("ignored.rs"), "pub fn should_not_index_me() {}\n").unwrap();
        std::fs::write(root.join("blob.bin"), [0u8, 1, 2, 0, 3]).unwrap();
        (tmp, root)
    }

    #[tokio::test]
    async fn full_index_then_search_symbol_and_repo_map() {
        let (_tmp, root) = ws();
        let idx = Indexer::open_in_memory(IndexConfig::default(), None).unwrap();
        let r = idx.ensure_indexed(&root).await.unwrap();
        assert_eq!(r.files_indexed, 4, "{r:?}"); // lib.rs, other.rs, notes.md, .gitignore
        assert!(r.meta.chunk_count >= 4);

        let hits = idx.search(&root, "context budget", 5, None).await.unwrap();
        assert!(!hits.is_empty());
        assert_eq!(hits[0].path, "src/lib.rs");
        assert_eq!(hits[0].symbol.as_deref(), Some("ContextBudget"));

        let only_other = idx
            .search(&root, "ContextBudget", 5, Some("src/other.rs"))
            .await
            .unwrap();
        assert!(only_other.iter().all(|h| h.path == "src/other.rs"));

        let syms = idx.find_symbol(&root, "allocate_budget", 10).unwrap();
        assert_eq!(syms.len(), 1);
        assert_eq!(syms[0].kind, "fn");
        assert!(idx
            .find_symbol(&root, "should_not_index_me", 10)
            .unwrap()
            .is_empty());

        let refs = idx.find_references(&root, "ContextBudget", 10).unwrap();
        assert!(
            refs.iter().any(|r| r.path == "src/other.rs"),
            "other.rs should mention ContextBudget: {refs:?}"
        );

        let map = idx.repo_map(&root, 4000, &["budget".into()]).unwrap();
        assert!(map.contains("src/lib.rs"));
        assert!(map.contains("allocate_budget"));
        assert!(!map.contains("ignored.rs"));
        let st = idx.status(&root).unwrap();
        assert!(st.indexed && !st.indexing);
        assert_eq!(st.meta.file_count, 4);
    }

    #[tokio::test]
    async fn incremental_reindexes_only_changed_file_and_removes_deleted() {
        let (_tmp, root) = ws();
        let cfg = IndexConfig {
            watch: false,
            ..IndexConfig::default()
        };
        let idx = Indexer::open_in_memory(cfg, None).unwrap();
        idx.ensure_indexed(&root).await.unwrap();

        let noop = idx.ensure_indexed(&root).await.unwrap();
        assert_eq!(noop.files_indexed, 0);
        assert_eq!(noop.files_removed, 0);

        // 改内容（大小变化保证 mtime/size 判定命中）。
        std::fs::write(
            root.join("src/other.rs"),
            "pub fn brand_new_function_name() {}\n// longer\n",
        )
        .unwrap();
        std::fs::remove_file(root.join("notes.md")).unwrap();
        let r = idx.ensure_indexed(&root).await.unwrap();
        assert_eq!(r.files_indexed, 1, "{r:?}");
        assert_eq!(r.files_removed, 1);
        assert!(idx
            .find_symbol(&root, "unrelated_widget", 5)
            .unwrap()
            .is_empty());
        assert_eq!(
            idx.find_symbol(&root, "brand_new_function_name", 5)
                .unwrap()
                .len(),
            1
        );
        assert!(idx
            .search(&root, "budgets", 5, Some("*.md"))
            .await
            .unwrap()
            .is_empty());

        // 只改 mtime 不改内容：touch 路径，不重建。
        let p = root.join("src/lib.rs");
        let content = std::fs::read(&p).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(&p, &content).unwrap();
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
        let f = std::fs::File::options().write(true).open(&p).unwrap();
        f.set_modified(later).unwrap();
        let r = idx.ensure_indexed(&root).await.unwrap();
        assert_eq!(r.files_indexed, 0, "same hash must not reindex: {r:?}");

        let rebuilt = idx.rebuild(&root).await.unwrap();
        assert!(
            rebuilt.files_seen >= 3,
            "rebuild should scan source files: {rebuilt:?}"
        );
        assert!(
            rebuilt.files_indexed >= 3 || rebuilt.meta.file_count >= 3,
            "rebuild should repopulate index: {rebuilt:?}"
        );
    }

    #[tokio::test]
    async fn max_files_marks_truncated() {
        let (_tmp, root) = ws();
        let cfg = IndexConfig {
            max_files: 2,
            ..IndexConfig::default()
        };
        let idx = Indexer::open_in_memory(cfg, None).unwrap();
        let r = idx.ensure_indexed(&root).await.unwrap();
        assert!(r.truncated);
        assert_eq!(r.files_seen, 2);
        assert!(idx.status(&root).unwrap().truncated);
    }
}
