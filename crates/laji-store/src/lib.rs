//! # laji-store
//!
//! [`SessionStore`](laji_core::SessionStore) 的 SQLite 实现。
//!
//! - DDL 来自仓库根 `migrations/`（通过 `include_str!` 嵌入），按版本号顺序应用，
//!   已应用版本记录在 `schema_migrations`；业务路径不含任何 DDL。
//! - 连接由 `Mutex` 序列化：P0 单 daemon、写入量小，简单可靠优先。
//! - 本 crate 是 **唯一** 持有 DDL 的地方：`state.db` 用 [`MIGRATIONS`]，
//!   代码索引库 `index.db` 用 [`INDEX_MIGRATIONS`]（由 `laji-index` 通过
//!   [`run_migrations`] 应用）。两库分离：索引可整体重建，不与 Run 事件争 WAL。

mod agent_graph_store;
mod checkpoint;
mod memory_store;

use std::path::Path;
use std::sync::Mutex;

use laji_core::ports::checkpoint::FileBaseline;
use laji_core::{
    AgentError, AgentResult, ApprovalMode, ChatMessage, CompactionArchiveRecord, ModelConfig, Role,
    RunBudget, RunKind, RunRecord, RunStatus, SessionStore, StoredRunEvent, TodoItem, UsageGroupBy,
    UsageQuery, UsageRecord, UsageRow,
};
use rusqlite::{params, Connection, OptionalExtension};

/// 版本表自身；每次启动幂等执行。
const MIGRATION_META: &str = include_str!("../../../migrations/000_schema_migrations.sql");

/// `state.db` 有序迁移列表。新增迁移：追加 `(版本号, include_str!)`，**不要**修改已发布条目。
pub const MIGRATIONS: &[(i64, &str)] = &[
    (1, include_str!("../../../migrations/001_init.sql")),
    (
        2,
        include_str!("../../../migrations/002_run_parent_and_approval.sql"),
    ),
    (3, include_str!("../../../migrations/004_checkpoints.sql")),
    (4, include_str!("../../../migrations/005_run_kind.sql")),
    (5, include_str!("../../../migrations/006_usage.sql")),
    (6, include_str!("../../../migrations/007_run_preset.sql")),
    (7, include_str!("../../../migrations/008_context_plane.sql")),
    (
        8,
        include_str!("../../../migrations/009_workspace_session_memory.sql"),
    ),
    (9, include_str!("../../../migrations/010_memory_v2.sql")),
    // 10 / 11 是已发布的「黑板」迁移槽位（task_states / run_handoffs），
    // 内容已在移除黑板时清空为 no-op。**编号不可回收**：老库的
    // `schema_migrations` 里记着这两个版本号，重编号会让重叠区间被跳过或重放。
    (10, include_str!("../../../migrations/011_task_state.sql")),
    (11, include_str!("../../../migrations/012_run_handoffs.sql")),
    (12, include_str!("../../../migrations/013_memory_v3.sql")),
    (
        13,
        include_str!("../../../migrations/014_run_tool_surface.sql"),
    ),
    (
        14,
        include_str!("../../../migrations/015_agent_spawn_edges.sql"),
    ),
    (
        15,
        include_str!("../../../migrations/016_subagent_isolation.sql"),
    ),
    (16, include_str!("../../../migrations/017_run_expert.sql")),
    (
        17,
        include_str!("../../../migrations/018_run_schedule_job.sql"),
    ),
    (
        18,
        include_str!("../../../migrations/019_run_sandbox_policy.sql"),
    ),
    (
        19,
        include_str!("../../../migrations/020_memory_candidates.sql"),
    ),
    (
        20,
        include_str!("../../../migrations/021_induction_watermark.sql"),
    ),
    (
        21,
        include_str!("../../../migrations/022_runs_session_window_index.sql"),
    ),
    (
        22,
        include_str!("../../../migrations/023_session_summary_soft_run_ref.sql"),
    ),
    (
        23,
        include_str!("../../../migrations/024_run_fork_from.sql"),
    ),
    (24, include_str!("../../../migrations/025_usage_cache_metadata.sql")),
    (25, include_str!("../../../migrations/026_run_file_versions.sql")),
];

/// `index.db`（代码索引）有序迁移列表；版本号与 `state.db` 独立计数。
/// 文件名沿用仓库 `migrations/` 的全局序号，避免两套 DDL 撞名。
pub const INDEX_MIGRATIONS: &[(i64, &str)] = &[
    (1, include_str!("../../../migrations/003_index.sql")),
    (
        2,
        include_str!("../../../migrations/004_index_symbol_refs.sql"),
    ),
    (3, include_str!("../../../migrations/005_index_phase2.sql")),
];

/// 对任意连接应用一组版本化迁移：幂等，已应用版本跳过；每个版本一个事务。
///
/// 这是 workspace 内唯一允许执行 DDL 的入口；调用方只传 `include_str!` 进来的 SQL 列表。
pub fn run_migrations(conn: &mut Connection, migrations: &[(i64, &str)]) -> AgentResult<()> {
    conn.execute_batch(MIGRATION_META).map_err(store_err)?;
    for (version, sql) in migrations {
        let applied: Option<i64> = conn
            .query_row(
                "SELECT version FROM schema_migrations WHERE version = ?1",
                params![version],
                |r| r.get(0),
            )
            .optional()
            .map_err(store_err)?;
        if applied.is_some() {
            continue;
        }
        let tx = conn.transaction().map_err(store_err)?;
        tx.execute_batch(sql)
            .map_err(|e| AgentError::Store(format!("migration {version}: {e}")))?;
        tx.execute(
            "INSERT INTO schema_migrations (version, applied_at_ms) VALUES (?1, ?2)",
            params![version, now_ms()],
        )
        .map_err(store_err)?;
        tx.commit().map_err(store_err)?;
    }
    Ok(())
}

const RUN_COLUMNS: &str = "run_id, workspace_root, user_prompt, mode, status, created_at_ms, updated_at_ms, budget_json, model_json, parent_run_id, approval_mode, kind, todos_json, preset, tool_surface, expert, schedule_job_id, sandbox_policy, fork_from_run_id";

pub struct SqliteStore {
    conn: Mutex<Connection>,
    memory_write_gate: std::sync::RwLock<laji_memory::WriteGateConfig>,
}

impl SqliteStore {
    pub fn set_memory_write_gate(&self, cfg: laji_memory::WriteGateConfig) {
        if let Ok(mut g) = self.memory_write_gate.write() {
            *g = cfg;
        }
    }

    pub fn open(path: &Path) -> AgentResult<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| AgentError::Store(e.to_string()))?;
        }
        let conn = Connection::open(path).map_err(|e| AgentError::Store(e.to_string()))?;
        // WAL + synchronous=NORMAL：SQLite WAL 模式官方推荐组合，进程崩溃安全且避免每条
        // AssistantDelta 触发一次 fsync；busy_timeout 防止瞬时锁冲突直接报错。
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;",
        )
        .map_err(|e| AgentError::Store(e.to_string()))?;
        // 打开时把上一轮残留的 WAL 并回主库（TRUNCATE，不是被动检查点）。
        //
        // 本项目的 `state.db` 实测长到 10 GB 而 -wal 从不回收：WAL 只在写满阈值时被动
        // 检查点，进程被杀（未响应后用户重启、或 launcher 直接 `taskkill /F`）就会把一份
        // 从未回写的日志留在磁盘上，下次启动只会在它后面继续追加。检查点失败（另一个连接
        // 检查点失败（另一个连接正在读、库被锁）不是启动失败的理由，所以吞掉。
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").ok();
        Ok(Self {
            conn: Mutex::new(conn),
            memory_write_gate: std::sync::RwLock::new(laji_memory::WriteGateConfig::default()),
        })
    }

    pub fn open_in_memory() -> AgentResult<Self> {
        let conn = Connection::open_in_memory().map_err(|e| AgentError::Store(e.to_string()))?;
        Ok(Self {
            conn: Mutex::new(conn),
            memory_write_gate: std::sync::RwLock::new(laji_memory::WriteGateConfig::default()),
        })
    }

    fn lock(&self) -> AgentResult<std::sync::MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|_| AgentError::Store("connection mutex poisoned".into()))
    }
}

/// 候选记忆的证据行（对应 `evidence_json` 的数组元素）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Evidence {
    pub session_id: String,
    pub summary_line: String,
    pub ts: i64,
}

/// `memory_profile_candidates` 的 Rust 行型；字段与表列一一对应。
/// `evidence_json` 在 Rust 侧反序列化为 `evidence`；`id` 为 `0` 时插入忽略。
#[derive(Debug, Clone, PartialEq)]
pub struct MemoryProfileCandidate {
    pub id: i64,
    pub candidate_key: String,
    pub namespace: String,
    pub content: String,
    pub kind: String,
    pub scope: String,
    pub confidence: f64,
    pub source: String,
    pub lane: String,
    pub status: String,
    pub rationale: Option<String>,
    pub evidence: Vec<Evidence>,
    pub evidence_count: i64,
    pub seen_count: i64,
    pub source_session_id: Option<String>,
    pub promoted_entry_id: Option<String>,
    pub supersedes: Option<i64>,
    pub reject_reason: Option<String>,
    pub induction_run_id: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub decided_at_ms: Option<i64>,
}

const CANDIDATE_COLUMNS: &str = "id, candidate_key, namespace, content, kind, scope, confidence, source, lane, status, rationale, evidence_json, evidence_count, seen_count, source_session_id, promoted_entry_id, supersedes, reject_reason, induction_run_id, created_at_ms, updated_at_ms, decided_at_ms";

fn map_candidate_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<MemoryProfileCandidate> {
    let evidence_json: String = row.get(11)?;
    let evidence: Vec<Evidence> = serde_json::from_str(&evidence_json).unwrap_or_default();
    Ok(MemoryProfileCandidate {
        id: row.get(0)?,
        candidate_key: row.get(1)?,
        namespace: row.get(2)?,
        content: row.get(3)?,
        kind: row.get(4)?,
        scope: row.get(5)?,
        confidence: row.get(6)?,
        source: row.get(7)?,
        lane: row.get(8)?,
        status: row.get(9)?,
        rationale: row.get(10)?,
        evidence,
        evidence_count: row.get(12)?,
        seen_count: row.get(13)?,
        source_session_id: row.get(14)?,
        promoted_entry_id: row.get(15)?,
        supersedes: row.get(16)?,
        reject_reason: row.get(17)?,
        induction_run_id: row.get(18)?,
        created_at_ms: row.get(19)?,
        updated_at_ms: row.get(20)?,
        decided_at_ms: row.get(21)?,
    })
}

fn store_err(e: impl std::fmt::Display) -> AgentError {
    AgentError::Store(e.to_string())
}

impl SqliteStore {
    /// 按 `(candidate_key, status='pending')` 幂等写入候选：
    /// 已存在则 `seen_count+1`、合并 `evidence`（按 session_id+summary_line 去重）、
    /// 刷新 `updated_at_ms`，返回既有 id；不存在则插入并返回新 id。
    pub fn insert_or_bump_candidate(&self, candidate: &MemoryProfileCandidate) -> AgentResult<i64> {
        let conn = self.lock()?;
        let existing: Option<(i64, String, i64)> = conn
            .query_row(
                "SELECT id, evidence_json, seen_count FROM memory_profile_candidates\n                 WHERE candidate_key = ?1 AND status = 'pending'",
                params![candidate.candidate_key],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(store_err)?;
        if let Some((id, existing_json, seen_count)) = existing {
            let mut merged: Vec<Evidence> =
                serde_json::from_str(&existing_json).unwrap_or_default();
            for ev in &candidate.evidence {
                if !merged
                    .iter()
                    .any(|m| m.session_id == ev.session_id && m.summary_line == ev.summary_line)
                {
                    merged.push(ev.clone());
                }
            }
            let merged_json = serde_json::to_string(&merged).map_err(store_err)?;
            conn.execute(
                "UPDATE memory_profile_candidates\n                 SET evidence_json = ?1, evidence_count = ?2, seen_count = ?3, updated_at_ms = ?4\n                 WHERE id = ?5",
                params![
                    merged_json,
                    merged.len() as i64,
                    seen_count + 1,
                    candidate.updated_at_ms,
                    id
                ],
            )
            .map_err(store_err)?;
            return Ok(id);
        }
        let evidence_json = serde_json::to_string(&candidate.evidence).map_err(store_err)?;
        conn.execute(
            "INSERT INTO memory_profile_candidates (\n                candidate_key, namespace, content, kind, scope, confidence, source, lane, status,\n                rationale, evidence_json, evidence_count, seen_count, source_session_id,\n                promoted_entry_id, supersedes, reject_reason, induction_run_id,\n                created_at_ms, updated_at_ms, decided_at_ms\n             ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21)",
            params![
                candidate.candidate_key,
                candidate.namespace,
                candidate.content,
                candidate.kind,
                candidate.scope,
                candidate.confidence,
                candidate.source,
                candidate.lane,
                candidate.status,
                candidate.rationale,
                evidence_json,
                candidate.evidence_count,
                candidate.seen_count,
                candidate.source_session_id,
                candidate.promoted_entry_id,
                candidate.supersedes,
                candidate.reject_reason,
                candidate.induction_run_id,
                candidate.created_at_ms,
                candidate.updated_at_ms,
                candidate.decided_at_ms,
            ],
        )
        .map_err(store_err)?;
        Ok(conn.last_insert_rowid())
    }

    /// 按 `status`（可选 `namespace`）读取候选队列，按 `created_at_ms` 递减。
    pub fn list_candidates(
        &self,
        namespace: Option<&str>,
        status: &str,
        limit: usize,
    ) -> AgentResult<Vec<MemoryProfileCandidate>> {
        let conn = self.lock()?;
        let limit = limit.max(1) as i64;
        let sql = format!(
            "SELECT {CANDIDATE_COLUMNS} FROM memory_profile_candidates\n             WHERE status = ?1 AND (?2 IS NULL OR namespace = ?2)\n             ORDER BY created_at_ms DESC LIMIT ?3"
        );
        let mut stmt = conn.prepare(&sql).map_err(store_err)?;
        let rows = stmt
            .query_map(params![status, namespace, limit], map_candidate_row)
            .map_err(store_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(store_err)
    }

    /// 裁决候选：写入目标状态、晋升条目/拒绝原因与 `decided_at_ms`；返回是否命中一行。
    pub fn decide_candidate(
        &self,
        id: i64,
        status: &str,
        promoted_entry_id: Option<&str>,
        reject_reason: Option<&str>,
        now_ms: i64,
    ) -> AgentResult<bool> {
        let conn = self.lock()?;
        let n = conn
            .execute(
                "UPDATE memory_profile_candidates\n                 SET status = ?1, promoted_entry_id = ?2, reject_reason = ?3,\n                     decided_at_ms = ?4, updated_at_ms = ?4\n                 WHERE id = ?5",
                params![status, promoted_entry_id, reject_reason, now_ms, id],
            )
            .map_err(store_err)?;
        Ok(n > 0)
    }

    /// 将候选标记为 `superseded`，并记录取代它的候选 id。
    pub fn mark_candidate_superseded(&self, id: i64, by_id: i64, now_ms: i64) -> AgentResult<bool> {
        let conn = self.lock()?;
        let n = conn
            .execute(
                "UPDATE memory_profile_candidates\n                 SET status = 'superseded', supersedes = ?1, decided_at_ms = ?2, updated_at_ms = ?2\n                 WHERE id = ?3",
                params![by_id, now_ms, id],
            )
            .map_err(store_err)?;
        Ok(n > 0)
    }

    /// 删除候选行（按 id）。归纳作业的「整批写入失败即回滚」用它撤掉本轮已写部分。
    pub fn delete_candidates(&self, ids: &[i64]) -> AgentResult<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(store_err)?;
        for id in ids {
            tx.execute(
                "DELETE FROM memory_profile_candidates WHERE id = ?1",
                params![id],
            )
            .map_err(store_err)?;
        }
        tx.commit().map_err(store_err)
    }

    /// 删除 `cutoff_ms` 之前就没再有过新活动的会话，返回删掉的轮数。
    ///
    /// 按**整个会话**删是唯一干净的粒度：`delete_runs_cascade` 一次抹掉该会话所有轮的
    /// `run_events` / checkpoints / 摘要，子代理轮的 parent 链不会留下悬空行。
    /// 保留期由调用方决定（daemon 启动时读配置），这里只执行。
    pub fn prune_history_before(&self, cutoff_ms: i64) -> AgentResult<usize> {
        self.prune_history(cutoff_ms, false)
    }

    /// 同 [`prune_history_before`](Self::prune_history_before)，但保留会话结论
    /// （`workspace_session_summaries`）。
    ///
    /// 时间线删了，「当时到底跑了什么」就只剩结论这一份记录 —— 这就是「结论比时间线留得久」
    /// 的实现方式。需要迁移 23：摘要表的 `latest_run_id` 不再带外键，否则删 runs 会被它拦住。
    pub fn prune_history_keeping_summaries(&self, cutoff_ms: i64) -> AgentResult<usize> {
        self.prune_history(cutoff_ms, true)
    }

    /// 同 [`prune_history_keeping_summaries`](Self::prune_history_keeping_summaries)，但结论有自己的
    /// 钟：`summary_cutoff_ms` 早于 `cutoff_ms` = 结论留得更久；到期的结论行在这一步真正删掉。
    ///
    /// 只有 bool 开关时 `summary_keep_days = 60` 与 `0` 完全同义（都是永不删），配置等于假的。
    pub fn prune_history_with_summary_cutoff(
        &self,
        cutoff_ms: i64,
        summary_cutoff_ms: i64,
    ) -> AgentResult<usize> {
        let removed = self.prune_history(cutoff_ms, summary_cutoff_ms < cutoff_ms)?;
        let conn = self.lock()?;
        conn.execute(
            "DELETE FROM workspace_session_summaries WHERE updated_at_ms < ?1",
            params![summary_cutoff_ms],
        )
        .map_err(store_err)?;
        Ok(removed)
    }

    fn prune_history(&self, cutoff_ms: i64, keep_summary: bool) -> AgentResult<usize> {
        // 只要剪枝用得到的四列：`RUN_COLUMNS` 里带 `user_prompt` / `todos_json`，几十万轮
        // 全量读出来是百 MB 级内存，而这里一个字段都用不上。
        let rows: Vec<(String, Option<String>, i32, i64)> = {
            let conn = self.lock()?;
            let mut stmt = conn
                .prepare("SELECT run_id, parent_run_id, status, created_at_ms FROM runs")
                .map_err(store_err)?;
            let iter = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
                .map_err(store_err)?;
            iter.collect::<Result<Vec<_>, _>>().map_err(store_err)?
        };
        let parent: std::collections::HashMap<&str, Option<&str>> = rows
            .iter()
            .map(|(id, p, _, _)| (id.as_str(), p.as_deref()))
            .collect();
        // 一次遍历就分好组：原来是「每个会话再把全表扫一遍 + 里面还做线性 find」，
        // 652 会话 × 3360 轮 = 200 万次比较，每次启动白烧。
        let mut by_root: std::collections::HashMap<String, Vec<usize>> =
            std::collections::HashMap::new();
        for (i, (id, p, _, _)) in rows.iter().enumerate() {
            let root = resolve_root_light(id, p.as_deref(), &parent);
            by_root.entry(root).or_default().push(i);
        }
        let mut removed = 0usize;
        for (root, members) in by_root {
            let last_ms = members.iter().map(|&i| rows[i].3).max().unwrap_or(0);
            if last_ms >= cutoff_ms {
                continue;
            }
            // 未到终态的轮不能跟着会话一起消失：它可能还在跑，或卡在等审批（现场就有一批被
            // taskkill 的半死轮次）。过期判定只看 `created_at_ms`，这一条是最后一道闸。
            if members
                .iter()
                .any(|&i| !RunStatus::from_i32(rows[i].2).is_some_and(RunStatus::is_terminal))
            {
                continue;
            }
            let ids: Vec<String> = members.iter().map(|&i| rows[i].0.clone()).collect();
            let placeholders = (0..ids.len()).map(|_| "?").collect::<Vec<_>>().join(",");
            // 快照到删除之间可能隔了几十秒，用户完全可能在这期间又在旧会话里开新一轮。
            // 删之前读一次当前状态，非零就整会话跳过 —— 不然后一轮会变成无根孤儿。
            let active: i64 = {
                let conn = self.lock()?;
                conn.query_row(
                    &format!(
                        "SELECT COUNT(*) FROM runs WHERE run_id IN ({placeholders}) \
                         AND status NOT IN (4, 5, 6)"
                    ),
                    rusqlite::params_from_iter(ids.iter()),
                    |r| r.get(0),
                )
                .map_err(store_err)?
            };
            if active > 0 {
                continue;
            }
            // 最大的子表先分片清掉，再把剩下的尾巴一个事务删干净：单事务删十几万行要
            // 独占整个连接几十秒，期间每个 RPC 都排在它后面 —— 那是把「卡死」从启动
            // 挪到了后台。
            self.prune_run_events_chunked(&ids)?;
            let conn = self.lock()?;
            delete_runs_cascade(&conn, &ids, &root, keep_summary)?;
            removed += ids.len();
        }
        Ok(removed)
    }

    /// 分批删 `run_events`：每批 5000 行、每批一个事务并放锁，让 RPC 和事件写入能插进来。
    fn prune_run_events_chunked(&self, run_ids: &[String]) -> AgentResult<()> {
        const CHUNK: i64 = 5_000;
        let placeholders = (0..run_ids.len())
            .map(|_| "?")
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "DELETE FROM run_events WHERE rowid IN \
             (SELECT rowid FROM run_events WHERE run_id IN ({placeholders}) LIMIT {CHUNK})"
        );
        loop {
            let conn = self.lock()?;
            let deleted = conn
                .execute(&sql, rusqlite::params_from_iter(run_ids.iter()))
                .map_err(store_err)?;
            drop(conn);
            if deleted < CHUNK as usize {
                return Ok(());
            }
        }
    }

    /// 把已提交的 WAL 并回主库并回收空洞（`VACUUM`）。
    ///
    /// 只能离线跑：`VACUUM` 重写整个文件（本机实测 10 GB 量级、分钟级），期间库被独占。
    /// 所以它不挂在启动路径上，由维护脚本或显式调用触发。
    ///
    /// 先回收孤儿内容块再 `VACUUM`：重写一次整库代价很大，把没人引用的
    /// `checkpoint_blobs` 留到重写之后就等于白重写一遍。
    pub fn compact(&self) -> AgentResult<()> {
        let conn = self.lock()?;
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .map_err(store_err)?;
        Self::gc_orphan_blobs(&conn)?;
        conn.execute_batch("VACUUM;").map_err(store_err)?;
        Ok(())
    }

    /// 回收没人引用的 `checkpoint_blobs` 内容块，返回删掉的块数。
    ///
    /// `checkpoint_blobs` 按 sha256 跨 checkpoint 去重共享，所以删会话时不能跟着删
    /// （`delete_runs_cascade` 只删 `checkpoint_files` / `checkpoints`）—— 那一步必然留下孤儿块。
    pub fn gc_orphan_checkpoint_blobs(&self) -> AgentResult<usize> {
        let conn = self.lock()?;
        Self::gc_orphan_blobs(&conn)
    }

    /// `blob_sha` 可空（超限快照只记 `too_large` 标记），所以用 `NOT EXISTS` 而不是 `NOT IN`：
    /// 子查询里只要出现一个 NULL，`NOT IN` 整体就变成 NULL，一行都删不掉。
    fn gc_orphan_blobs(conn: &rusqlite::Connection) -> AgentResult<usize> {
        conn.execute(
            "DELETE FROM checkpoint_blobs WHERE NOT EXISTS \
             (SELECT 1 FROM checkpoint_files f WHERE f.blob_sha = checkpoint_blobs.sha256)",
            [],
        )
        .map_err(store_err)
    }

    /// 读归纳水位；从未跑过时返回 `None`（调用方当「从未跑过」处理）。
    pub fn induction_watermark(&self, workspace_id: &str) -> AgentResult<Option<(i64, u32, i64)>> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT last_run_ms, runs_today, day_start_ms FROM memory_induction_watermark\n             WHERE workspace_id = ?1",
            params![workspace_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(store_err)
    }

    /// 写归纳水位（UPSERT）：作业成功推进后才调用；失败则下次仍是旧水位（可重跑）。
    pub fn set_induction_watermark(
        &self,
        workspace_id: &str,
        last_run_ms: i64,
        runs_today: u32,
        day_start_ms: i64,
        updated_at_ms: i64,
    ) -> AgentResult<()> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO memory_induction_watermark\n                 (workspace_id, last_run_ms, runs_today, day_start_ms, updated_at_ms)\n             VALUES (?1, ?2, ?3, ?4, ?5)\n             ON CONFLICT(workspace_id) DO UPDATE SET\n                 last_run_ms = excluded.last_run_ms,\n                 runs_today = excluded.runs_today,\n                 day_start_ms = excluded.day_start_ms,\n                 updated_at_ms = excluded.updated_at_ms",
            params![workspace_id, last_run_ms, runs_today, day_start_ms, updated_at_ms],
        )
        .map_err(store_err)?;
        Ok(())
    }

    /// 有已终结会话摘要的工作区键，按最近活动递减。归纳 ticker 用它找到「该归纳谁」。
    ///
    /// 返回 `(workspace_key, 会话数)`；会话数按 `workspace_session_summaries` 的行数算，
    /// 用于「终态会话数是否达阈」的判定与审计，不拉会话正文。
    pub fn list_induction_workspaces(&self, limit: usize) -> AgentResult<Vec<(String, u32)>> {
        let conn = self.lock()?;
        let limit = limit.max(1) as i64;
        let mut stmt = conn
            .prepare(
                "SELECT workspace_root, COUNT(*), MAX(updated_at_ms) AS last_ms\n                 FROM workspace_session_summaries\n                 WHERE workspace_root != ''\n                 GROUP BY workspace_root\n                 ORDER BY last_ms DESC LIMIT ?1",
            )
            .map_err(store_err)?;
        let rows = stmt
            .query_map(params![limit], |r| {
                let key: String = r.get(0)?;
                let count: i64 = r.get(1)?;
                Ok((key, count.max(0) as u32))
            })
            .map_err(store_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(store_err)
    }
}

fn insert_run_events(conn: &Connection, events: &[StoredRunEvent]) -> AgentResult<()> {
    let mut stmt = conn
        .prepare_cached(
            "INSERT INTO run_events (run_id, event_seq, timestamp_ms, payload_json) VALUES (?1, ?2, ?3, ?4)",
        )
        .map_err(store_err)?;
    for event in events {
        stmt.execute(params![
            event.run_id,
            event.event_seq as i64,
            event.timestamp_ms,
            event.payload_json,
        ])
        .map_err(store_err)?;
    }
    Ok(())
}

fn encode_run_messages(messages: &[ChatMessage]) -> AgentResult<Vec<(&'static str, String)>> {
        messages
            .iter()
            .map(|msg| Ok((role_str(&msg.role), serde_json::to_string(msg).map_err(store_err)?)))
            .collect()
}

fn write_run_messages(
    tx: &rusqlite::Transaction<'_>,
    run_id: &str,
    encoded: &[(&str, String)],
) -> AgentResult<()> {
    let mut del = tx
        .prepare_cached("DELETE FROM run_messages WHERE run_id = ?1 AND msg_index >= ?2")
        .map_err(store_err)?;
    del.execute(params![run_id, encoded.len() as i64])
        .map_err(store_err)?;
    let mut upsert = tx
        .prepare_cached(
            "INSERT INTO run_messages (run_id, msg_index, role, content_json) \
             VALUES (?1, ?2, ?3, ?4) \
             ON CONFLICT(run_id, msg_index) DO UPDATE \
             SET role = excluded.role, content_json = excluded.content_json \
             WHERE role != excluded.role OR content_json != excluded.content_json",
        )
        .map_err(store_err)?;
    for (idx, (role, json)) in encoded.iter().enumerate() {
        upsert
            .execute(params![run_id, idx as i64, *role, json])
            .map_err(store_err)?;
    }
    Ok(())
}

fn write_interrupted_run(
    tx: &rusqlite::Transaction<'_>,
    run_id: &str,
    messages: Option<&[(&str, String)]>,
    events: &[StoredRunEvent],
) -> AgentResult<bool> {
    let finished_at = now_ms();
    let updated = tx.execute(
        "UPDATE runs SET status = ?1, updated_at_ms = ?2
         WHERE run_id = ?3 AND status IN (?4, ?5, ?6)",
        params![
            RunStatus::Failed as i32,
            finished_at,
            run_id,
            RunStatus::Created as i32,
            RunStatus::Executing as i32,
            RunStatus::AwaitingApproval as i32,
        ],
    ).map_err(store_err)?;
    if updated == 0 {
        return Ok(false);
    }
    if let Some(messages) = messages {
        write_run_messages(tx, run_id, messages)?;
    }
    insert_run_events(tx, events)?;
    agent_graph_store::update_job_status(
        tx, run_id, laji_core::SubagentJobStatus::Failed, Some(finished_at),
    )?;
    Ok(true)
}

impl SessionStore for SqliteStore {
    fn migrate(&self) -> AgentResult<()> {
        let mut conn = self.lock()?;
        run_migrations(&mut conn, MIGRATIONS)
    }

    fn create_run(&self, run: &RunRecord) -> AgentResult<()> {
        let budget_json = serde_json::to_string(&run.budget).map_err(store_err)?;
        let model_json = serde_json::to_string(&run.model).map_err(store_err)?;
        // 从未调用 update_todos 的 Run 存 NULL 而不是 "[]"：读取时两者都映射为空列表。
        let todos_json = if run.todos.is_empty() {
            None
        } else {
            Some(serde_json::to_string(&run.todos).map_err(store_err)?)
        };
        let conn = self.lock()?;
        conn.execute(
            &format!("INSERT INTO runs ({RUN_COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)"),
            params![
                run.run_id,
                run.workspace_root.to_string_lossy(),
                run.user_prompt,
                run.mode,
                run.status as i32,
                run.created_at_ms,
                run.updated_at_ms,
                budget_json,
                model_json,
                run.parent_run_id,
                run.approval_mode as i32,
                run.kind as i32,
                todos_json,
                run.preset.as_deref().unwrap_or(""),
                run.tool_surface.resolve() as i32,
                run.expert.as_str(),
                run.schedule_job_id.as_deref().unwrap_or(""),
                run.sandbox_policy as i32,
                run.fork_from_run_id,
            ],
        )
        .map_err(store_err)?;
        Ok(())
    }

    /// 分叉会话：把 `anchor_run_id` 所在的整条会话复制成一条新会话。
    ///
    /// runs / run_events / run_messages 一起复制，新链每一轮拿到新 run_id、parent 按映射重写；
    /// 新链根的 `fork_from_run_id` 指向源会话根，留着以后回溯。子 agent 的 run 不复制。
    fn fork_session(
        &self,
        anchor_run_id: &str,
        target_workspace_root: Option<&str>,
    ) -> AgentResult<String> {
        let anchor = self.get_run(anchor_run_id)?;
        // 源会话在哪个工作区查历史链；复制出来的行落在 target（工作树分叉时是新 checkout）。
        let source_workspace = anchor.workspace_root.to_string_lossy().to_string();
        let workspace = target_workspace_root
            .map(str::to_string)
            .unwrap_or_else(|| source_workspace.clone());
        let root_id = laji_core::session_digest::resolve_session_root(
            anchor_run_id,
            self as &dyn SessionStore,
        )?;
        let ids = self.list_session_run_ids(&source_workspace, &root_id)?;
        let mut records = Vec::with_capacity(ids.len());
        for id in ids {
            match self.get_run(&id) {
                Ok(r) => records.push(r),
                Err(AgentError::RunNotFound(_)) => continue,
                Err(e) => return Err(e),
            }
        }
        records.retain(|r| r.kind != RunKind::Subagent);
        records.sort_by_key(|r| r.created_at_ms);
        let mut remap: std::collections::HashMap<String, String> =
            std::collections::HashMap::with_capacity(records.len());
        for r in &records {
            remap.insert(r.run_id.clone(), uuid::Uuid::new_v4().to_string());
        }
        let new_root = remap
            .get(&root_id)
            .cloned()
            .ok_or_else(|| AgentError::RunNotFound(root_id.clone()))?;
        let now = chrono::Utc::now().timestamp_millis();
        // 整段历史平移到此刻：侧栏按「组内最新一轮」的时间排序与显示，
        // 所以对齐最后一轮——历史全部回到过去，会话本身显示「刚刚」。
        // 照抄源时间会让刚分叉出来的会话沉到十天前、日期显示成源会话那一天。
        // 整体平移（而不是只改某一轮）保留轮次之间的间隔，时间线里的耗时才对得上。
        let last_created = records.last().map(|r| r.created_at_ms).unwrap_or(now);
        let delta = now - last_created;
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(store_err)?;
        for r in &records {
            let new_id = remap[&r.run_id].as_str();
            let parent = r
                .parent_run_id
                .as_ref()
                .and_then(|p| remap.get(p))
                .map(|s| s.to_string());
            let fork_from = if r.run_id == root_id { Some(root_id.clone()) } else { None };
            let budget_json = serde_json::to_string(&r.budget).map_err(store_err)?;
            let model_json = serde_json::to_string(&r.model).map_err(store_err)?;
            let todos_json = if r.todos.is_empty() {
                None
            } else {
                Some(serde_json::to_string(&r.todos).map_err(store_err)?)
            };
            tx.execute(
                &format!("INSERT INTO runs ({RUN_COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)"),
                params![
                    new_id,
                    workspace.as_str(),
                    r.user_prompt,
                    r.mode,
                    r.status as i32,
                    r.created_at_ms + delta,
                    r.updated_at_ms + delta,
                    budget_json,
                    model_json,
                    parent,
                    r.approval_mode as i32,
                    r.kind as i32,
                    todos_json,
                    r.preset.as_deref().unwrap_or(""),
                    r.tool_surface.resolve() as i32,
                    r.expert.as_str(),
                    r.schedule_job_id.as_deref().unwrap_or(""),
                    r.sandbox_policy as i32,
                    fork_from,
                ],
            )
            .map_err(store_err)?;
            tx.execute(
                "INSERT INTO run_events (run_id, event_seq, timestamp_ms, payload_json) SELECT ?1, event_seq, timestamp_ms + ?3, payload_json FROM run_events WHERE run_id = ?2",
                params![new_id, r.run_id, delta],
            )
            .map_err(store_err)?;
            tx.execute(
                "INSERT INTO run_messages (run_id, msg_index, role, content_json) SELECT ?1, msg_index, role, content_json FROM run_messages WHERE run_id = ?2",
                params![new_id, r.run_id],
            )
            .map_err(store_err)?;
            tx.execute(
                "INSERT INTO run_file_versions (run_id, rel_path, digest)
                 SELECT ?1, rel_path, digest FROM run_file_versions WHERE run_id = ?2",
                params![new_id, r.run_id],
            )
            .map_err(store_err)?;
        }
        tx.commit().map_err(store_err)?;
        Ok(new_root)
    }

    fn update_run_todos(&self, run_id: &str, todos: &[TodoItem]) -> AgentResult<()> {
        let json = serde_json::to_string(todos).map_err(store_err)?;
        let conn = self.lock()?;
        let n = conn
            .execute(
                "UPDATE runs SET todos_json = ?1, updated_at_ms = ?2 WHERE run_id = ?3",
                params![json, now_ms(), run_id],
            )
            .map_err(store_err)?;
        if n == 0 {
            return Err(AgentError::RunNotFound(run_id.into()));
        }
        Ok(())
    }

    fn update_run_status(&self, run_id: &str, status: RunStatus) -> AgentResult<()> {
        let conn = self.lock()?;
        let n = conn
            .execute(
                "UPDATE runs SET status = ?1, updated_at_ms = ?2 WHERE run_id = ?3",
                params![status as i32, now_ms(), run_id],
            )
            .map_err(store_err)?;
        if n == 0 {
            return Err(AgentError::RunNotFound(run_id.into()));
        }
        Ok(())
    }

    fn update_run_model(&self, run_id: &str, model: &ModelConfig) -> AgentResult<()> {
        let json = serde_json::to_string(model).map_err(store_err)?;
        let conn = self.lock()?;
        let n = conn
            .execute(
                "UPDATE runs SET model_json = ?1, updated_at_ms = ?2 WHERE run_id = ?3",
                params![json, now_ms(), run_id],
            )
            .map_err(store_err)?;
        if n == 0 {
            return Err(AgentError::RunNotFound(run_id.into()));
        }
        Ok(())
    }

    fn update_run_approval_mode(&self, run_id: &str, mode: ApprovalMode) -> AgentResult<()> {
        let conn = self.lock()?;
        let n = conn
            .execute(
                "UPDATE runs SET approval_mode = ?1, updated_at_ms = ?2 WHERE run_id = ?3",
                params![mode as i32, now_ms(), run_id],
            )
            .map_err(store_err)?;
        if n == 0 {
            return Err(AgentError::RunNotFound(run_id.into()));
        }
        Ok(())
    }

    fn update_run_policy(
        &self,
        run_id: &str,
        mode: ApprovalMode,
        sandbox: laji_core::SandboxPolicy,
    ) -> AgentResult<()> {
        let conn = self.lock()?;
        let n = conn
            .execute(
                "UPDATE runs SET approval_mode = ?1, sandbox_policy = ?2, updated_at_ms = ?3 WHERE run_id = ?4",
                params![mode as i32, sandbox as i32, now_ms(), run_id],
            )
            .map_err(store_err)?;
        if n == 0 {
            return Err(AgentError::RunNotFound(run_id.into()));
        }
        Ok(())
    }

    fn update_run_prompt(&self, run_id: &str, prompt: &str) -> AgentResult<()> {
        let conn = self.lock()?;
        let n = conn
            .execute(
                "UPDATE runs SET user_prompt = ?1, updated_at_ms = ?2 WHERE run_id = ?3",
                params![prompt, now_ms(), run_id],
            )
            .map_err(store_err)?;
        if n == 0 {
            return Err(AgentError::RunNotFound(run_id.into()));
        }
        Ok(())
    }

    fn get_run(&self, run_id: &str) -> AgentResult<RunRecord> {
        let conn = self.lock()?;
        // Session ancestry walks repeat this lookup for every parent. Cache only
        // the compiled statement; status and workspace always come from SQLite.
        let mut stmt = conn
            .prepare_cached(&format!("SELECT {RUN_COLUMNS} FROM runs WHERE run_id = ?1"))
            .map_err(store_err)?;
        stmt.query_row(params![run_id], map_run_row)
            .map_err(|e| match e {
                rusqlite::Error::QueryReturnedNoRows => AgentError::RunNotFound(run_id.into()),
                other => store_err(other),
            })
    }

    fn list_runs(&self, limit: u32, include_subagents: bool) -> AgentResult<Vec<RunRecord>> {
        let conn = self.lock()?;
        // 两条固定 SQL 而不是拼 WHERE：让 SQLite 分别缓存执行计划。
        let sql = if include_subagents {
            format!("SELECT {RUN_COLUMNS} FROM runs ORDER BY created_at_ms DESC LIMIT ?1")
        } else {
            format!(
                "SELECT {RUN_COLUMNS} FROM runs WHERE kind = {} ORDER BY created_at_ms DESC LIMIT ?1",
                RunKind::Root as i32
            )
        };
        let mut stmt = conn.prepare(&sql).map_err(store_err)?;
        let rows = stmt
            .query_map(params![limit], map_run_row)
            .map_err(store_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(store_err)
    }

    fn list_runs_by_session(
        &self,
        session_limit: u32,
        include_subagents: bool,
    ) -> AgentResult<Vec<RunRecord>> {
        let conn = self.lock()?;
        // 会话根 = `parent_run_id IS NULL`（见 migrations/002：NULL = 新会话）。
        // 窗口按工作区独立：每个工作区各取最新 `session_limit` 个会话根（见 migrations/022 的
        // 部分索引）。全局共享一个窗口时，活跃工作区会把其它工作区的会话顶出列表，
        // 表现为「置顶了却看不到」。`session_limit == 0` = **不设窗口**：侧栏是列表页，
        // 「更早的会话取不回来」不是它该有的状态。
        // 再递归收进这些会话的全部轮次与子代理分支；UNION（非 UNION ALL）兼作环保护。
        // `idx_runs_parent` 支撑递归那一步。
        // 窗口按「会话里最新一轮」而不是根 run 的时间排名：长会话与分叉出来的会话
        // 根可能很旧，只看根会把「刚刚还在聊的会话」连同它的新轮次一起挤出侧栏
        // （表现为最近里完全看不到）。
        // `run_id` 作为并列 tiebreaker，让同毫秒创建的会话有确定顺序。
        let kind_clause = if include_subagents {
            String::new()
        } else {
            format!("AND kind = {}", RunKind::Root as i32)
        };
        // 两条固定 SQL（有窗口 / 无窗口）而不是拼 WHERE：让 SQLite 分别缓存执行计划。
        let sql = if session_limit == 0 {
            format!(
                "WITH RECURSIVE seeds(run_id) AS (
                     SELECT run_id FROM runs WHERE parent_run_id IS NULL
                 ), tree(run_id) AS (
                     SELECT run_id FROM seeds
                     UNION
                     SELECT r.run_id FROM runs r JOIN tree t ON r.parent_run_id = t.run_id
                 )
                 SELECT {RUN_COLUMNS} FROM runs WHERE run_id IN (SELECT run_id FROM tree) {kind_clause}
                 ORDER BY created_at_ms DESC"
            )
        } else {
            format!(
                "WITH RECURSIVE roots(run_id, workspace_root) AS (
                     SELECT run_id, workspace_root FROM runs WHERE parent_run_id IS NULL
                 ), tree(root_id, run_id) AS (
                     SELECT run_id, run_id FROM roots
                     UNION
                     SELECT t.root_id, r.run_id FROM runs r JOIN tree t ON r.parent_run_id = t.run_id
                 ), activity(root_id, latest_at_ms) AS (
                     SELECT t.root_id, MAX(run.created_at_ms)
                       FROM tree t JOIN runs run ON run.run_id = t.run_id
                      GROUP BY t.root_id
                 ), picked(root_id) AS (
                     SELECT ranked.root_id FROM (
                         SELECT a.root_id,
                                ROW_NUMBER() OVER (
                                    PARTITION BY roots.workspace_root
                                    ORDER BY a.latest_at_ms DESC, a.root_id DESC
                                ) AS rn
                           FROM activity a JOIN roots ON roots.run_id = a.root_id
                     ) AS ranked
                     WHERE ranked.rn <= ?1
                 )
                 SELECT {RUN_COLUMNS} FROM runs
                  WHERE run_id IN (SELECT t.run_id FROM tree t JOIN picked p ON p.root_id = t.root_id)
                  {kind_clause}
                  ORDER BY created_at_ms DESC"
            )
        };
        let mut stmt = conn.prepare(&sql).map_err(store_err)?;
        let rows = if session_limit == 0 {
            stmt.query_map(params![], map_run_row)
        } else {
            stmt.query_map(params![session_limit as i64], map_run_row)
        }
        .map_err(store_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(store_err)
    }

    fn list_unfinished_runs(&self) -> AgentResult<Vec<RunRecord>> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {RUN_COLUMNS} FROM runs WHERE status IN (?1, ?2, ?3) ORDER BY created_at_ms ASC"
            ))
            .map_err(store_err)?;
        let rows = stmt
            .query_map(
                params![
                    RunStatus::Created as i32,
                    RunStatus::Executing as i32,
                    RunStatus::AwaitingApproval as i32
                ],
                map_run_row,
            )
            .map_err(store_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(store_err)
    }

    fn commit_interrupted_run(
        &self,
        run_id: &str,
        messages: Option<&[ChatMessage]>,
        events: &[StoredRunEvent],
    ) -> AgentResult<bool> {
        let encoded = messages.map(encode_run_messages).transpose()?;
        let mut conn = self.lock()?;
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(store_err)?;
        let committed = write_interrupted_run(&tx, run_id, encoded.as_deref(), events)?;
        tx.commit().map_err(store_err)?;
        Ok(committed)
    }

    fn append_event(&self, event: &StoredRunEvent) -> AgentResult<()> {
        let conn = self.lock()?;
        insert_run_events(&conn, std::slice::from_ref(event))
    }

    fn append_events_batch(&self, events: &[StoredRunEvent]) -> AgentResult<()> {
        match events {
            [] => Ok(()),
            [event] => self.append_event(event),
            _ => {
                let mut conn = self.lock()?;
                let tx = conn.transaction().map_err(store_err)?;
                insert_run_events(&tx, events)?;
                tx.commit().map_err(store_err)
            }
        }
    }

    fn list_events(&self, run_id: &str, after_seq: u64) -> AgentResult<Vec<StoredRunEvent>> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(
                "SELECT run_id, event_seq, timestamp_ms, payload_json FROM run_events
                 WHERE run_id = ?1 AND event_seq > ?2 ORDER BY event_seq ASC",
            )
            .map_err(store_err)?;
        let rows = stmt
            .query_map(params![run_id, after_seq as i64], |row| {
                Ok(StoredRunEvent {
                    run_id: row.get(0)?,
                    event_seq: row.get::<_, i64>(1)? as u64,
                    timestamp_ms: row.get(2)?,
                    payload_json: row.get(3)?,
                })
            })
            .map_err(store_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(store_err)
    }

    fn list_events_page(
        &self,
        run_id: &str,
        after_seq: u64,
        limit: u32,
    ) -> AgentResult<Vec<StoredRunEvent>> {
        // 真分页：单批 LIMIT，调用方批间让锁。持有连接 Mutex 的时间 = 单批耗时，
        // 而不是整个 run 历史的读取 + 反序列化耗时。
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(
                "SELECT run_id, event_seq, timestamp_ms, payload_json FROM run_events
                 WHERE run_id = ?1 AND event_seq > ?2 ORDER BY event_seq ASC LIMIT ?3",
            )
            .map_err(store_err)?;
        let rows = stmt
            .query_map(params![run_id, after_seq as i64, limit as i64], |row| {
                Ok(StoredRunEvent {
                    run_id: row.get(0)?,
                    event_seq: row.get::<_, i64>(1)? as u64,
                    timestamp_ms: row.get(2)?,
                    payload_json: row.get(3)?,
                })
            })
            .map_err(store_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(store_err)
    }

    fn last_event_seq(&self, run_id: &str) -> AgentResult<u64> {
        let conn = self.lock()?;
        let v: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(event_seq), 0) FROM run_events WHERE run_id = ?1",
                params![run_id],
                |r| r.get(0),
            )
            .map_err(store_err)?;
        Ok(v.max(0) as u64)
    }

    fn last_event_at_ms(&self, run_id: &str) -> AgentResult<i64> {
        let conn = self.lock()?;
        let v: Option<i64> = conn
            .query_row(
                "SELECT MAX(timestamp_ms) FROM run_events WHERE run_id = ?1",
                params![run_id],
                |r| r.get(0),
            )
            .map_err(store_err)?;
        Ok(v.unwrap_or(0))
    }

    fn replace_messages(&self, run_id: &str, messages: &[ChatMessage]) -> AgentResult<()> {
        self.replace_messages_with_versions(run_id, messages, &[])
    }

    fn load_file_versions(&self, run_id: &str) -> AgentResult<Vec<FileBaseline>> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare("SELECT rel_path, digest FROM run_file_versions WHERE run_id = ?1")
            .map_err(store_err)?;
        let rows = stmt
            .query_map([run_id], |row| {
                Ok(FileBaseline {
                    rel_path: row.get(0)?,
                    digest: row.get(1)?,
                })
            })
            .map_err(store_err)?;
        rows.collect::<Result<_, _>>().map_err(store_err)
    }

    fn replace_messages_with_versions(
        &self,
        run_id: &str,
        messages: &[ChatMessage],
        changes: &[FileBaseline],
    ) -> AgentResult<()> {
        // 先在锁外完成 JSON 序列化，避免长会话持全局 SQLite Mutex 做 CPU 序列化。
        let encoded = encode_run_messages(messages)?;
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(store_err)?;
        write_run_messages(&tx, run_id, &encoded)?;
        if !changes.is_empty() {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO run_file_versions (run_id, rel_path, digest) VALUES (?1, ?2, ?3)
                 ON CONFLICT(run_id, rel_path) DO UPDATE SET digest = excluded.digest",
                )
                .map_err(store_err)?;
            for file in changes {
                stmt.execute(params![run_id, file.rel_path, file.digest])
                    .map_err(store_err)?;
            }
        }
        tx.commit().map_err(store_err)
    }

    fn load_messages(&self, run_id: &str) -> AgentResult<Vec<ChatMessage>> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(
                "SELECT content_json FROM run_messages WHERE run_id = ?1 ORDER BY msg_index ASC",
            )
            .map_err(store_err)?;
        let rows = stmt
            .query_map(params![run_id], |row| row.get::<_, String>(0))
            .map_err(store_err)?;
        let mut out = Vec::new();
        for row in rows {
            let json = row.map_err(store_err)?;
            out.push(serde_json::from_str(&json).map_err(store_err)?);
        }
        Ok(out)
    }

    fn record_usage(&self, u: &UsageRecord) -> AgentResult<()> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO usage (run_id, profile, provider, model_id, input_tokens, output_tokens,
                                cache_read_tokens, cost_usd_micros, cached, ts_ms,
                                cache_read_reported, input_estimated, call_kind)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                u.run_id,
                u.profile,
                u.provider,
                u.model_id,
                u.input_tokens as i64,
                u.output_tokens as i64,
                u.cache_read_tokens as i64,
                u.cost_usd_micros as i64,
                u.cached as i32,
                u.ts_ms,
                u.cache_read_reported,
                u.input_estimated,
                u.call_kind,
            ],
        )
        .map_err(store_err)?;
        Ok(())
    }

    fn query_usage(&self, q: &UsageQuery) -> AgentResult<(Vec<UsageRow>, UsageRow)> {
        // 分组键在 SQL 侧计算：DAY 用 UTC 日期，MODEL 用 provider/model_id，RUN 用 run_id。
        let key_expr = match q.group_by {
            UsageGroupBy::Day => "strftime('%Y-%m-%d', u.ts_ms / 1000, 'unixepoch')",
            UsageGroupBy::Model => "u.provider || '/' || u.model_id",
            UsageGroupBy::Run => "u.run_id",
        };
        let order = match q.group_by {
            UsageGroupBy::Run => "MAX(u.ts_ms) DESC",
            _ => "key ASC",
        };
        let mut where_sql = String::from("1 = 1");
        let mut args: Vec<rusqlite::types::Value> = Vec::new();
        if let Some(ws) = &q.workspace_root {
            args.push(ws.clone().into());
            where_sql.push_str(&format!(" AND r.workspace_root = ?{}", args.len()));
        }
        if let Some(since) = q.since_ms {
            args.push(since.into());
            where_sql.push_str(&format!(" AND u.ts_ms >= ?{}", args.len()));
        }
        if let Some(until) = q.until_ms {
            args.push(until.into());
            where_sql.push_str(&format!(" AND u.ts_ms <= ?{}", args.len()));
        }
        let sql = format!(
            "SELECT {key_expr} AS key,
                    GROUP_CONCAT(DISTINCT u.profile), GROUP_CONCAT(DISTINCT u.provider), GROUP_CONCAT(DISTINCT u.model_id),
                    SUM(u.input_tokens), SUM(u.output_tokens), SUM(u.cache_read_tokens), SUM(u.cost_usd_micros),
                    COUNT(*), SUM(u.cached), COUNT(DISTINCT u.run_id), MIN(u.ts_ms), MAX(u.ts_ms)
             FROM usage u JOIN runs r ON r.run_id = u.run_id
             WHERE {where_sql}
             GROUP BY key
             ORDER BY {order}"
        );
        let conn = self.lock()?;
        let mut stmt = conn.prepare(&sql).map_err(store_err)?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(args.iter()), map_usage_row)
            .map_err(store_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(store_err)?;

        let mut totals = UsageRow::default();
        let mut profiles = std::collections::BTreeSet::new();
        let mut providers = std::collections::BTreeSet::new();
        let mut models = std::collections::BTreeSet::new();
        for r in &rows {
            totals.input_tokens += r.input_tokens;
            totals.output_tokens += r.output_tokens;
            totals.cache_read_tokens += r.cache_read_tokens;
            totals.cost_usd_micros += r.cost_usd_micros;
            totals.calls += r.calls;
            totals.cached_calls += r.cached_calls;
            // 跨组的 Run 去重在 SQL 里做不到（Run 可跨天 / 跨模型）；totals.runs 单独统计。
            profiles.extend(
                r.profile
                    .split(',')
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
            );
            providers.extend(
                r.provider
                    .split(',')
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
            );
            models.extend(
                r.model_id
                    .split(',')
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
            );
            if totals.first_ts_ms == 0 || (r.first_ts_ms > 0 && r.first_ts_ms < totals.first_ts_ms)
            {
                totals.first_ts_ms = r.first_ts_ms;
            }
            totals.last_ts_ms = totals.last_ts_ms.max(r.last_ts_ms);
        }
        totals.profile = join_sorted(&profiles);
        totals.provider = join_sorted(&providers);
        totals.model_id = join_sorted(&models);
        if !rows.is_empty() {
            let runs_sql = format!(
                "SELECT COUNT(DISTINCT u.run_id) FROM usage u JOIN runs r ON r.run_id = u.run_id WHERE {where_sql}"
            );
            totals.runs = conn
                .query_row(&runs_sql, rusqlite::params_from_iter(args.iter()), |r| {
                    r.get::<_, i64>(0)
                })
                .map_err(store_err)? as u32;
        }
        Ok((rows, totals))
    }

    fn model_cache_get(&self, cache_key: &str, now_ms: i64) -> AgentResult<Option<String>> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT response_text FROM model_cache WHERE cache_key = ?1 AND expires_at_ms > ?2",
            params![cache_key, now_ms],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(store_err)
    }

    fn model_cache_put(
        &self,
        cache_key: &str,
        profile: &str,
        response_text: &str,
        now_ms: i64,
        expires_at_ms: i64,
    ) -> AgentResult<()> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(store_err)?;
        tx.execute(
            "DELETE FROM model_cache WHERE expires_at_ms <= ?1",
            params![now_ms],
        )
        .map_err(store_err)?;
        tx.execute(
            "INSERT OR REPLACE INTO model_cache (cache_key, profile, response_text, created_at_ms, expires_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![cache_key, profile, response_text, now_ms, expires_at_ms],
        )
        .map_err(store_err)?;
        tx.commit().map_err(store_err)
    }

    fn put_compaction_archive(&self, archive: &CompactionArchiveRecord) -> AgentResult<()> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT OR REPLACE INTO compaction_archives
             (compaction_id, run_id, created_at_ms, messages_before_json, replaced_middle_json, summary_text)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                archive.compaction_id,
                archive.run_id,
                archive.created_at_ms,
                archive.messages_before_json,
                archive.replaced_middle_json,
                archive.summary_text,
            ],
        )
        .map_err(store_err)?;
        Ok(())
    }

    fn get_compaction_archive(
        &self,
        compaction_id: &str,
    ) -> AgentResult<Option<CompactionArchiveRecord>> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT compaction_id, run_id, created_at_ms, messages_before_json, replaced_middle_json, summary_text
             FROM compaction_archives WHERE compaction_id = ?1",
            params![compaction_id],
            |r| {
                Ok(CompactionArchiveRecord {
                    compaction_id: r.get(0)?,
                    run_id: r.get(1)?,
                    created_at_ms: r.get(2)?,
                    messages_before_json: r.get(3)?,
                    replaced_middle_json: r.get(4)?,
                    summary_text: r.get(5)?,
                })
            },
        )
        .optional()
        .map_err(store_err)
    }

    fn list_compaction_archives(&self, run_id: &str) -> AgentResult<Vec<CompactionArchiveRecord>> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(
                "SELECT compaction_id, run_id, created_at_ms, messages_before_json, replaced_middle_json, summary_text
                 FROM compaction_archives WHERE run_id = ?1 ORDER BY created_at_ms ASC",
            )
            .map_err(store_err)?;
        let rows = stmt
            .query_map(params![run_id], |r| {
                Ok(CompactionArchiveRecord {
                    compaction_id: r.get(0)?,
                    run_id: r.get(1)?,
                    created_at_ms: r.get(2)?,
                    messages_before_json: r.get(3)?,
                    replaced_middle_json: r.get(4)?,
                    summary_text: r.get(5)?,
                })
            })
            .map_err(store_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(store_err)
    }

    fn put_pruned_tool_blob(
        &self,
        run_id: &str,
        call_id: &str,
        original_hash: &str,
        content: &str,
    ) -> AgentResult<()> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT OR REPLACE INTO pruned_tool_blobs (run_id, call_id, original_hash, content, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![run_id, call_id, original_hash, content, now_ms()],
        )
        .map_err(store_err)?;
        Ok(())
    }

    fn get_pruned_tool_blob(
        &self,
        run_id: &str,
        call_id: &str,
        original_hash: &str,
    ) -> AgentResult<Option<String>> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT content FROM pruned_tool_blobs WHERE run_id = ?1 AND call_id = ?2 AND original_hash = ?3",
            params![run_id, call_id, original_hash],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(store_err)
    }

    fn get_pruned_tool_blob_by_call(
        &self,
        run_id: &str,
        call_id: &str,
    ) -> AgentResult<Option<String>> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT content FROM pruned_tool_blobs WHERE run_id = ?1 AND call_id = ?2 \
             ORDER BY created_at_ms DESC LIMIT 1",
            params![run_id, call_id],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(store_err)
    }

    fn upsert_workspace_session_summary(
        &self,
        summary: &laji_core::WorkspaceSessionSummary,
    ) -> AgentResult<()> {
        let files_json = serde_json::to_string(&summary.files_changed)
            .map_err(|e| store_err(format!("files_changed json: {e}")))?;
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO workspace_session_summaries (
                session_root_run_id, workspace_root, latest_run_id, title, status,
                files_changed_json, outcome_excerpt, turn_count, updated_at_ms
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
             ON CONFLICT(session_root_run_id) DO UPDATE SET
                workspace_root = excluded.workspace_root,
                latest_run_id = excluded.latest_run_id,
                title = excluded.title,
                status = excluded.status,
                files_changed_json = excluded.files_changed_json,
                outcome_excerpt = excluded.outcome_excerpt,
                turn_count = excluded.turn_count,
                updated_at_ms = excluded.updated_at_ms",
            params![
                summary.session_root_run_id,
                summary.workspace_root,
                summary.latest_run_id,
                summary.title,
                summary.status as i32,
                files_json,
                summary.outcome_excerpt,
                summary.turn_count,
                summary.updated_at_ms,
            ],
        )
        .map_err(store_err)?;
        Ok(())
    }

    fn list_workspace_session_summaries(
        &self,
        workspace_root: &str,
        limit: u32,
        exclude_session_root: Option<&str>,
    ) -> AgentResult<Vec<laji_core::WorkspaceSessionSummary>> {
        let conn = self.lock()?;
        let limit = limit.max(1).min(50) as i64;
        if let Some(ex) = exclude_session_root {
            let mut stmt = conn
                .prepare(
                    "SELECT session_root_run_id, workspace_root, latest_run_id, title, status,
                            files_changed_json, outcome_excerpt, turn_count, updated_at_ms,
                            conclusion, coverage_json, coverage_note, title_discriminator
                     FROM workspace_session_summaries
                     WHERE workspace_root = ?1 AND session_root_run_id != ?2
                     ORDER BY updated_at_ms DESC LIMIT ?3",
                )
                .map_err(store_err)?;
            let rows = stmt
                .query_map(params![workspace_root, ex, limit], map_session_summary_row)
                .map_err(store_err)?;
            rows.collect::<Result<Vec<_>, _>>().map_err(store_err)
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT session_root_run_id, workspace_root, latest_run_id, title, status,
                            files_changed_json, outcome_excerpt, turn_count, updated_at_ms,
                            conclusion, coverage_json, coverage_note, title_discriminator
                     FROM workspace_session_summaries
                     WHERE workspace_root = ?1
                     ORDER BY updated_at_ms DESC LIMIT ?2",
                )
                .map_err(store_err)?;
            let rows = stmt
                .query_map(params![workspace_root, limit], map_session_summary_row)
                .map_err(store_err)?;
            rows.collect::<Result<Vec<_>, _>>().map_err(store_err)
        }
    }

    /// 会话树里所有 run id（根 + 续跑、并行分支、子 agent）。
    /// 记录已不在库里（例如侧栏残留的幽灵任务）时返回空列表而不是 RunNotFound，
    /// 删除因此幂等：`runs:dismiss` 不会因为找不到记录而整条失败、任务永远删不掉。
    fn list_session_run_ids(
        &self,
        workspace_root: &str,
        session_root_run_id: &str,
    ) -> AgentResult<Vec<String>> {
        let root = match self.get_run(session_root_run_id) {
            Ok(root) => root,
            Err(AgentError::RunNotFound(_)) => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        if root.workspace_root.to_string_lossy() != workspace_root {
            return Err(AgentError::RunNotFound(session_root_run_id.into()));
        }
        let runs = list_runs_in_workspace(self, workspace_root)?;
        let run_ids = collect_session_run_ids(session_root_run_id, &runs);
        if run_ids.is_empty() {
            return Err(AgentError::RunNotFound(session_root_run_id.into()));
        }
        Ok(run_ids)
    }

    fn delete_session(
        &self,
        workspace_root: &str,
        session_root_run_id: &str,
    ) -> AgentResult<Vec<String>> {
        let run_ids = self.list_session_run_ids(workspace_root, session_root_run_id)?;
        let conn = self.lock()?;
        delete_runs_cascade(&conn, &run_ids, session_root_run_id, false)?;
        Ok(run_ids)
    }
}

fn list_runs_in_workspace(
    store: &SqliteStore,
    workspace_root: &str,
) -> AgentResult<Vec<RunRecord>> {
    let conn = store.lock()?;
    let sql = format!("SELECT {RUN_COLUMNS} FROM runs WHERE workspace_root = ?1");
    let mut stmt = conn.prepare(&sql).map_err(store_err)?;
    let rows = stmt
        .query_map(params![workspace_root], map_run_row)
        .map_err(store_err)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(store_err)
}

fn resolve_session_root_id(
    run_id: &str,
    parent_run_id: Option<&str>,
    by_id: &std::collections::HashMap<&str, &RunRecord>,
) -> String {
    let Some(parent) = parent_run_id else {
        return run_id.to_string();
    };
    let mut id = parent;
    let mut seen = std::collections::HashSet::new();
    while !seen.contains(id) {
        seen.insert(id);
        let Some(row) = by_id.get(id) else {
            return id.to_string();
        };
        if row.parent_run_id.is_none() {
            return row.run_id.clone();
        }
        id = row.parent_run_id.as_deref().unwrap_or(id);
    }
    run_id.to_string()
}

/// 沿 `parent_run_id` 走到会话根，与 `resolve_session_root_id` 同语义。
///
/// 单开一个是因为剪枝手上只有 id / parent 两张轻表（不载入整行），而旧签名要求
/// `&HashMap<&str, &RunRecord>`。父链缺失或成环时停在哪里就把哪里当根。
fn resolve_root_light(
    run_id: &str,
    parent_run_id: Option<&str>,
    parent: &std::collections::HashMap<&str, Option<&str>>,
) -> String {
    let mut id = run_id;
    let mut next = parent_run_id;
    let mut seen = std::collections::HashSet::new();
    while let Some(p) = next {
        if !seen.insert(p) {
            break;
        }
        id = p;
        next = parent.get(p).copied().flatten();
    }
    id.to_string()
}

fn collect_session_run_ids(session_root: &str, runs: &[RunRecord]) -> Vec<String> {
    let by_id: std::collections::HashMap<&str, &RunRecord> =
        runs.iter().map(|r| (r.run_id.as_str(), r)).collect();
    let mut out: Vec<String> = runs
        .iter()
        .filter(|r| {
            resolve_session_root_id(&r.run_id, r.parent_run_id.as_deref(), &by_id) == session_root
        })
        .map(|r| r.run_id.clone())
        .collect();
    out.sort_by_key(|id| {
        runs.iter()
            .find(|r| r.run_id == *id)
            .map(|r| r.created_at_ms)
            .unwrap_or(0)
    });
    out
}

fn delete_runs_cascade(
    conn: &rusqlite::Connection,
    run_ids: &[String],
    session_root_run_id: &str,
    keep_summary: bool,
) -> AgentResult<()> {
    if run_ids.is_empty() {
        return Ok(());
    }
    let placeholders = (0..run_ids.len())
        .map(|_| "?")
        .collect::<Vec<_>>()
        .join(",");
    let tx = conn.unchecked_transaction().map_err(store_err)?;

    tx.execute(
        &format!(
            "DELETE FROM checkpoint_files WHERE checkpoint_id IN \
             (SELECT checkpoint_id FROM checkpoints WHERE run_id IN ({placeholders}))"
        ),
        rusqlite::params_from_iter(run_ids.iter()),
    )
    .map_err(store_err)?;
    tx.execute(
        &format!("DELETE FROM checkpoints WHERE run_id IN ({placeholders})"),
        rusqlite::params_from_iter(run_ids.iter()),
    )
    .map_err(store_err)?;
    tx.execute(
        &format!("DELETE FROM run_events WHERE run_id IN ({placeholders})"),
        rusqlite::params_from_iter(run_ids.iter()),
    )
    .map_err(store_err)?;
    tx.execute(
        &format!("DELETE FROM run_messages WHERE run_id IN ({placeholders})"),
        rusqlite::params_from_iter(run_ids.iter()),
    )
    .map_err(store_err)?;
    tx.execute(
        &format!("DELETE FROM usage WHERE run_id IN ({placeholders})"),
        rusqlite::params_from_iter(run_ids.iter()),
    )
    .map_err(store_err)?;
    tx.execute(
        &format!("DELETE FROM compaction_archives WHERE run_id IN ({placeholders})"),
        rusqlite::params_from_iter(run_ids.iter()),
    )
    .map_err(store_err)?;
    tx.execute(
        &format!("DELETE FROM pruned_tool_blobs WHERE run_id IN ({placeholders})"),
        rusqlite::params_from_iter(run_ids.iter()),
    )
    .map_err(store_err)?;
    // agent_spawn_edges.child_run_id 带 FK 指向 runs(run_id)，必须先于 runs 删除，
    // 否则 delete_session 在含子代理运行的会话上必然报 FOREIGN KEY constraint failed。
    tx.execute(
        &format!("DELETE FROM agent_spawn_edges WHERE child_run_id IN ({placeholders})"),
        rusqlite::params_from_iter(run_ids.iter()),
    )
    .map_err(store_err)?;
    // 结论层可以比时间线留得久（`[daemon].summary_keep_days`）：迁移 23 之后
    // `latest_run_id` 只是普通字符串引用，run 没了也不会把这一行拖下水。
    if !keep_summary {
        tx.execute(
            "DELETE FROM workspace_session_summaries WHERE session_root_run_id = ?1",
            params![session_root_run_id],
        )
        .map_err(store_err)?;
    }
    tx.execute(
        &format!("DELETE FROM runs WHERE run_id IN ({placeholders})"),
        rusqlite::params_from_iter(run_ids.iter()),
    )
    .map_err(store_err)?;
    tx.commit().map_err(store_err)?;
    Ok(())
}

/// `GROUP_CONCAT(DISTINCT …)` 的顺序不确定；统一排序去重后逗号连接。
fn normalize_concat(raw: Option<String>) -> String {
    let set: std::collections::BTreeSet<String> = raw
        .unwrap_or_default()
        .split(',')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    join_sorted(&set)
}

fn join_sorted(set: &std::collections::BTreeSet<String>) -> String {
    set.iter().cloned().collect::<Vec<_>>().join(",")
}

fn map_usage_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<UsageRow> {
    Ok(UsageRow {
        key: row.get(0)?,
        profile: normalize_concat(row.get(1)?),
        provider: normalize_concat(row.get(2)?),
        model_id: normalize_concat(row.get(3)?),
        input_tokens: row.get::<_, i64>(4)?.max(0) as u64,
        output_tokens: row.get::<_, i64>(5)?.max(0) as u64,
        cache_read_tokens: row.get::<_, i64>(6)?.max(0) as u64,
        cost_usd_micros: row.get::<_, i64>(7)?.max(0) as u64,
        calls: row.get::<_, i64>(8)?.max(0) as u32,
        cached_calls: row.get::<_, i64>(9)?.max(0) as u32,
        runs: row.get::<_, i64>(10)?.max(0) as u32,
        first_ts_ms: row.get(11)?,
        last_ts_ms: row.get(12)?,
    })
}

fn map_session_summary_row(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<laji_core::WorkspaceSessionSummary> {
    use laji_core::{RunStatus, WorkspaceSessionSummary};
    let status_i: i32 = row.get(4)?;
    let status = RunStatus::from_i32(status_i).unwrap_or(RunStatus::Failed);
    let files_json: String = row.get(5)?;
    let files_changed: Vec<String> = serde_json::from_str(&files_json).unwrap_or_default();
    Ok(WorkspaceSessionSummary {
        session_root_run_id: row.get(0)?,
        workspace_root: row.get(1)?,
        latest_run_id: row.get(2)?,
        title: row.get(3)?,
        status,
        files_changed,
        outcome_excerpt: row.get(6)?,
        turn_count: row.get::<_, i64>(7)?.max(1) as u32,
        updated_at_ms: row.get(8)?,
        conclusion: row.get(9)?,
        coverage_json: row.get(10)?,
        coverage_note: row.get(11)?,
        title_discriminator: row.get(12)?,
    })
}

fn map_run_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RunRecord> {
    let status_i: i32 = row.get(4)?;
    let budget: RunBudget = serde_json::from_str(&row.get::<_, String>(7)?)
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    let model: laji_core::ModelConfig = serde_json::from_str(&row.get::<_, String>(8)?)
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    let approval_i: i32 = row.get(10)?;
    let kind_i: i32 = row.get(11)?;
    let todos: Vec<TodoItem> = match row.get::<_, Option<String>>(12)? {
        Some(json) => serde_json::from_str(&json)
            .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?,
        None => Vec::new(),
    };
    let preset_raw: String = row.get(13)?;
    let tool_surface_i: i32 = row.get(14)?;
    let expert: String = row.get(15)?;
    let schedule_job_raw: String = row.get(16)?;
    let sandbox_i: i32 = row.get(17)?;
    let fork_from: Option<String> = row.get(18)?;
    Ok(RunRecord {
        run_id: row.get(0)?,
        workspace_root: row.get::<_, String>(1)?.into(),
        user_prompt: row.get(2)?,
        mode: row.get(3)?,
        // 未知状态值按 Failed 处理：宁可让用户看到失败，不可伪装成进行中。
        status: RunStatus::from_i32(status_i).unwrap_or(RunStatus::Failed),
        created_at_ms: row.get(5)?,
        updated_at_ms: row.get(6)?,
        budget,
        model,
        parent_run_id: row.get(9)?,
        approval_mode: ApprovalMode::from_i32(approval_i).unwrap_or_default(),
        kind: RunKind::from_i32(kind_i).unwrap_or_default(),
        todos,
        preset: if preset_raw.is_empty() {
            None
        } else {
            Some(preset_raw)
        },
        tool_surface: laji_core::ToolSurface::from_i32(tool_surface_i)
            .unwrap_or(laji_core::ToolSurface::Code),
        expert,
        schedule_job_id: if schedule_job_raw.trim().is_empty() {
            None
        } else {
            Some(schedule_job_raw)
        },
        sandbox_policy: laji_core::SandboxPolicy::from_i32(sandbox_i).unwrap_or_default(),
        fork_from_run_id: fork_from,
    })
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub use memory_store::ensure_memory_migrated;

fn role_str(role: &Role) -> &'static str {
    match role {
        Role::System => "system",
        Role::User => "user",
        Role::Assistant => "assistant",
        Role::Tool => "tool",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ModelConfig;
    use std::path::PathBuf;

    fn run(id: &str, parent: Option<&str>) -> RunRecord {
        RunRecord {
            run_id: id.into(),
            workspace_root: PathBuf::from("/tmp/ws"),
            user_prompt: "hi".into(),
            mode: 1,
            status: RunStatus::Created,
            created_at_ms: 1,
            updated_at_ms: 1,
            budget: RunBudget::default(),
            model: ModelConfig::direct("openai_compatible", "gpt-4o-mini", ""),
            parent_run_id: parent.map(str::to_string),
            fork_from_run_id: None,
            approval_mode: ApprovalMode::Auto,
            kind: RunKind::Root,
            todos: Vec::new(),
            preset: None,
            tool_surface: laji_core::ToolSurface::Code,
            expert: String::new(),
            schedule_job_id: None,
            sandbox_policy: laji_core::SandboxPolicy::Unspecified,
        }
    }

    fn restart_events() -> [StoredRunEvent; 2] {
        [
            StoredRunEvent {
                run_id: "interrupted".into(),
                event_seq: 2,
                timestamp_ms: 2,
                payload_json: r#"{"type":"error","code":"daemon_restarted"}"#.into(),
            },
            StoredRunEvent {
                run_id: "interrupted".into(),
                event_seq: 3,
                timestamp_ms: 2,
                payload_json: format!(r#"{{"type":"status","status":{}}}"#, RunStatus::Failed as i32),
            },
        ]
    }

    #[test]
    fn interrupted_transaction_child() {
        let Some(dir) = std::env::var_os("LAJI_TEST_INTERRUPTED_TRANSACTION_DIR") else {
            return;
        };
        let dir = PathBuf::from(dir);
        let store = SqliteStore::open(&dir.join("state.db")).unwrap();
        let mut conn = store.lock().unwrap();
        let tx = conn.transaction().unwrap();
        let messages = encode_run_messages(&[ChatMessage::user("repaired")]).unwrap();
        assert!(write_interrupted_run(&tx, "interrupted", Some(&messages), &restart_events()).unwrap());
        std::fs::write(dir.join("ready"), b"").unwrap();
        // The parent kills this process while the production write set is open.
        loop {
            std::thread::park();
        }
    }

    #[test]
    fn killing_recovery_before_commit_leaves_the_run_retryable() {
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("state.db");
        let file = dir.path().join("written-by-tool.txt");
        std::fs::write(&file, "one write\n").unwrap();
        {
            let store = SqliteStore::open(&db).unwrap();
            store.migrate().unwrap();
            store.create_run(&run("interrupted", None)).unwrap();
            store.update_run_status("interrupted", RunStatus::Executing).unwrap();
            store.replace_messages("interrupted", &[ChatMessage::user("original")]).unwrap();
            store.append_event(&StoredRunEvent {
                run_id: "interrupted".into(),
                event_seq: 1,
                timestamp_ms: 1,
                payload_json: r#"{"type":"tool_finished","call_id":"write"}"#.into(),
            }).unwrap();
        }
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "tests::interrupted_transaction_child"])
            .env("LAJI_TEST_INTERRUPTED_TRANSACTION_DIR", dir.path())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let started = Instant::now();
        let ready = dir.path().join("ready");
        while !ready.exists() && started.elapsed() < Duration::from_secs(10) {
            assert!(child.try_wait().unwrap().is_none(), "recovery child exited before the transaction");
            std::thread::sleep(Duration::from_millis(10));
        }
        child.kill().unwrap();
        assert!(!child.wait().unwrap().success());
        assert!(ready.exists(), "recovery child did not reach the commit boundary");

        let store = SqliteStore::open(&db).unwrap();
        assert_eq!(store.get_run("interrupted").unwrap().status, RunStatus::Executing);
        assert_eq!(store.load_messages("interrupted").unwrap()[0].content, "original");
        assert_eq!(store.last_event_seq("interrupted").unwrap(), 1);
        let messages = [ChatMessage::user("repaired")];
        assert!(store.commit_interrupted_run("interrupted", Some(&messages), &restart_events()).unwrap());
        assert!(!store.commit_interrupted_run("interrupted", Some(&messages), &restart_events()).unwrap());
        assert_eq!(store.load_messages("interrupted").unwrap()[0].content, "repaired");
        assert_eq!(store.get_run("interrupted").unwrap().status, RunStatus::Failed);
        let events = store.list_events("interrupted", 0).unwrap();
        assert_eq!(events.iter().map(|ev| ev.event_seq).collect::<Vec<_>>(), [1, 2, 3]);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "one write\n");
    }

    #[test]
    fn file_versions_follow_history_without_leaking_between_forks() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("runs.db");
        let file = |digest| FileBaseline {
            rel_path: "src/main.rs".into(),
            digest,
        };
        {
            let store = SqliteStore::open(&db).unwrap();
            store.migrate().unwrap();
            store.create_run(&run("source", None)).unwrap();
            store
                .replace_messages_with_versions(
                    "source",
                    &[ChatMessage::user("read")],
                    &[file(Some([1; 32]))],
                )
                .unwrap();
        }
        let store = SqliteStore::open(&db).unwrap();
        store.migrate().unwrap();
        let fork = store.fork_session("source", None).unwrap();
        assert_eq!(
            store.load_file_versions(&fork).unwrap(),
            vec![file(Some([1; 32]))]
        );
        store
            .replace_messages_with_versions(&fork, &[ChatMessage::user("deleted")], &[file(None)])
            .unwrap();
        assert_eq!(
            store.load_file_versions("source").unwrap(),
            vec![file(Some([1; 32]))]
        );
        assert_eq!(store.load_file_versions(&fork).unwrap(), vec![file(None)]);
        store.delete_session("/tmp/ws", &fork).unwrap();
        assert!(store.load_file_versions(&fork).unwrap().is_empty());
        assert_eq!(store.load_file_versions("source").unwrap().len(), 1);
    }

    #[test]
    fn failed_file_version_commit_does_not_publish_the_new_transcript() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        store.create_run(&run("root", None)).unwrap();
        store
            .replace_messages("root", &[ChatMessage::user("original")])
            .unwrap();
        store
            .lock()
            .unwrap()
            .execute_batch(
                "CREATE TEMP TRIGGER fail_file_guard BEFORE INSERT ON run_file_versions
             BEGIN SELECT RAISE(ABORT, 'test file guard write failure'); END;",
            )
            .unwrap();
        let result = store.replace_messages_with_versions(
            "root",
            &[ChatMessage::user("would be inconsistent")],
            &[FileBaseline {
                rel_path: "a.rs".into(),
                digest: Some([2; 32]),
            }],
        );
        assert!(result.is_err());
        assert_eq!(store.load_messages("root").unwrap()[0].content, "original");
        assert!(store.load_file_versions("root").unwrap().is_empty());
    }

    #[test]
    fn fork_session_copies_the_whole_conversation_into_new_ids() {
        use laji_core::ChatMessage;
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        let mut root_run = run("root", None);
        root_run.created_at_ms = 1_000;
        store.create_run(&root_run).unwrap();
        let mut follow = run("follow", Some("root"));
        // 第二轮比第一轮晓 18m15s：平移后这个间隔必须留着。
        follow.created_at_ms = 1_000 + 1_118_000;
        store.create_run(&follow).unwrap();
        store
            .append_event(&StoredRunEvent {
                run_id: "root".into(),
                event_seq: 1,
                timestamp_ms: 2,
                payload_json: "{\"kind\":\"assistant_delta\"}".into(),
            })
            .unwrap();
        store
            .replace_messages(
                "root",
                &[ChatMessage::user("hi"), ChatMessage::assistant("yo")],
            )
            .unwrap();

        let started = chrono::Utc::now().timestamp_millis();
        let new_root = store.fork_session("follow", None).unwrap();
        assert_ne!(new_root, "root");

        let copied = store.get_run(&new_root).unwrap();
        assert!(copied.parent_run_id.is_none());
        assert_eq!(copied.fork_from_run_id.as_deref(), Some("root"));
        // 两轮都复制，事件与消息跟着走。
        let ws = copied.workspace_root.to_string_lossy().to_string();
        let copied_turns: Vec<_> = store
            .list_session_run_ids(&ws, &new_root)
            .unwrap()
            .into_iter()
            .map(|id| store.get_run(&id).unwrap())
            .collect();
        // 最后一轮落在「刚刚」（侧栏按组内最新一轮排序与显示），
        // 整段历史回到它前面，轮次间隔原样保留。
        let last_turn = copied_turns.iter().max_by_key(|r| r.created_at_ms).unwrap();
        assert!(
            (last_turn.created_at_ms - started).abs() < 5_000,
            "forked session should end at fork time, got {}",
            last_turn.created_at_ms
        );
        assert!(
            (started - copied.created_at_ms - 1_118_000).abs() < 5_000,
            "turn spacing must survive the shift, root at {}",
            copied.created_at_ms
        );
        assert_eq!(store.list_session_run_ids(&ws, &new_root).unwrap().len(), 2);
        let copied_events = store.list_events(&new_root, 0).unwrap();
        assert_eq!(copied_events.len(), 1);
        // 事件时间跟着平移，时间线里的轮次间隔才不变。
        assert!(
            (copied_events[0].timestamp_ms - copied.created_at_ms).abs() < 5_000,
            "event timestamps should shift with the session, got {}",
            copied_events[0].timestamp_ms
        );
        assert_eq!(store.load_messages(&new_root).unwrap().len(), 2);
        // 源会话一条不少。
        assert_eq!(store.list_session_run_ids(&ws, "root").unwrap().len(), 2);
        assert_eq!(store.load_messages("root").unwrap().len(), 2);

        // 工作树分叉：复制出的行落在新目录，源会话仍在原目录。
        let moved = store.fork_session("root", Some("/tmp/wt")).unwrap();
        assert_eq!(
            store.get_run(&moved).unwrap().workspace_root,
            PathBuf::from("/tmp/wt")
        );
        assert_eq!(store.list_session_run_ids("/tmp/wt", &moved).unwrap().len(), 2);
        assert_eq!(store.load_messages(&moved).unwrap().len(), 2);
        assert!(store.list_session_run_ids(&ws, "root").unwrap().len() == 2);
    }

    #[test]
    fn pruned_blob_is_lookupable_by_call_id_without_the_hash() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        store.create_run(&run("root", None)).unwrap();

        store
            .put_pruned_tool_blob("root", "c1", "h1", "v1")
            .unwrap();
        // 同一 call_id 的旧版本：反查必须给最新的那份。
        // 让两行 `created_at_ms` 分开，避免同毫秒插入让排序退化成不保证的顺序。
        std::thread::sleep(std::time::Duration::from_millis(3));
        store
            .put_pruned_tool_blob("root", "c1", "h2", "v2")
            .unwrap();
        store
            .put_pruned_tool_blob("root", "c2", "h3", "other")
            .unwrap();

        assert_eq!(
            store.get_pruned_tool_blob_by_call("root", "c1").unwrap(),
            Some("v2".to_string()),
            "模型只知道 call_id，反查必须命中最近一次被清前的原文"
        );
        assert_eq!(
            store.get_pruned_tool_blob_by_call("root", "c9").unwrap(),
            None
        );
        assert_eq!(
            store
                .get_pruned_tool_blob_by_call("other-run", "c1")
                .unwrap(),
            None,
            "反查不得跨 Run"
        );
        // 已知 hash 的精确取回仍然照旧。
        assert_eq!(
            store.get_pruned_tool_blob("root", "c1", "h1").unwrap(),
            Some("v1".to_string())
        );
    }

    #[test]
    fn delete_session_removes_root_follow_ups_and_subagents() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        store.create_run(&run("root", None)).unwrap();
        let mut follow = run("follow", Some("root"));
        follow.created_at_ms = 2;
        store.create_run(&follow).unwrap();
        let mut child = run("sub", Some("root"));
        child.kind = RunKind::Subagent;
        child.created_at_ms = 3;
        store.create_run(&child).unwrap();

        let deleted = store
            .delete_session("/tmp/ws", "root")
            .expect("delete session");
        assert_eq!(deleted, vec!["root", "follow", "sub"]);
        assert!(store.get_run("root").is_err());
        assert!(store.get_run("follow").is_err());
        assert!(store.get_run("sub").is_err());
        assert!(store.list_runs(10, true).unwrap().is_empty());
    }

    /// 回归锁：删除必须幂等 —— 侧栏里残留的「幽灵任务」（记录已不在库里）也要能删掉，
    /// 不能因为 RunNotFound 让 `runs:dismiss` 整条失败、任务永远留在侧栏。
    #[test]
    fn delete_session_missing_root_is_idempotent() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();

        let deleted = store
            .delete_session("/tmp/ws", "ghost")
            .expect("deleting a session that no longer exists must succeed");
        assert!(deleted.is_empty());

        // 存在但属于别的 workspace：仍按 RunNotFound 拒绝，不得误删。
        store.create_run(&run("root", None)).unwrap();
        assert!(store.delete_session("/tmp/other-ws", "root").is_err());
        assert!(
            store.get_run("root").is_ok(),
            "跨 workspace 的删除不得误删记录"
        );
    }

    /// 回归锁：保留期只能按**整个会话**删。按单轮删会留下一个根轮已经没了、只剩后续轮的孤儿会话，
    /// 而侧栏与回放都靠根轮定位。
    #[test]
    fn prune_history_before_deletes_only_whole_old_sessions() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();

        let mut old = run("old-root", None);
        old.created_at_ms = 1_000;
        old.status = RunStatus::Completed;
        store.create_run(&old).unwrap();
        let mut old_follow = run("old-follow", Some("old-root"));
        old_follow.created_at_ms = 2_000;
        old_follow.status = RunStatus::Completed;
        store.create_run(&old_follow).unwrap();
        let mut fresh = run("new-root", None);
        fresh.created_at_ms = 9_000;
        fresh.status = RunStatus::Completed;
        store.create_run(&fresh).unwrap();

        let removed = store.prune_history_before(5_000).unwrap();

        assert_eq!(removed, 2, "根轮 + 它的后续轮一起走");
        assert!(store.get_run("old-root").is_err());
        assert!(store.get_run("old-follow").is_err());
        assert!(store.get_run("new-root").is_ok(), "窗口内的会话不得动");
    }

    /// 回归锁：结论层必须活过 runs（迁移 23）。时间线删了，「那场会话到底干了什么」就只剩
    /// 摘要这一份记录 —— 它跟着一起没，等于把结论也删了。
    #[test]
    fn prune_history_keeping_summaries_preserves_conclusions() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();

        let mut old = run("old-root", None);
        old.created_at_ms = 1_000;
        old.status = RunStatus::Completed;
        store.create_run(&old).unwrap();
        let mut fresh = run("new-root", None);
        fresh.created_at_ms = 9_000;
        fresh.status = RunStatus::Completed;
        store.create_run(&fresh).unwrap();
        let ws = old.workspace_root.to_string_lossy().to_string();
        let conn = store.lock().unwrap();
        for root in ["old-root", "new-root"] {
            conn.execute(
                "INSERT INTO workspace_session_summaries\n                 (session_root_run_id, workspace_root, latest_run_id, title, status,\n                  files_changed_json, outcome_excerpt, turn_count, updated_at_ms, conclusion)\n                 VALUES (?1, ?2, ?1, 'title', 0, '[]', '', 1, 0, 'concluded')",
                params![root, ws],
            )
            .unwrap();
        }
        drop(conn);

        assert_eq!(store.prune_history_keeping_summaries(5_000).unwrap(), 1);
        assert!(store.get_run("old-root").is_err(), "时间线照旧按保留期过期");
        let left = store
            .list_workspace_session_summaries(&ws, 10, None)
            .unwrap();
        assert_eq!(left.len(), 2, "过期的会话结论必须留下");
        let kept = left
            .iter()
            .find(|s| s.session_root_run_id == "old-root")
            .expect("旧会话的摘要还在");
        assert_eq!(
            kept.conclusion.as_deref(),
            Some("concluded"),
            "迁移不得丢列"
        );
    }

    /// 回归锁：默认语义（不保留摘要）必须把结论跟着时间线一起删 —— 否则「删会话」在 UI 上
    /// 删不掉任何东西，只会积一层看不见的行。
    #[test]
    fn prune_history_before_still_drops_summaries() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        let mut old = run("old-root", None);
        old.created_at_ms = 1_000;
        old.status = RunStatus::Completed;
        store.create_run(&old).unwrap();
        let ws = old.workspace_root.to_string_lossy().to_string();
        store
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO workspace_session_summaries\n                 (session_root_run_id, workspace_root, latest_run_id, title, status, updated_at_ms)\n                 VALUES ('old-root', ?1, 'old-root', 'title', 0, 0)",
                params![ws],
            )
            .unwrap();

        store.prune_history_before(5_000).unwrap();

        assert!(store
            .list_workspace_session_summaries(&ws, 10, None)
            .unwrap()
            .is_empty());
    }

    /// 回归锁：会话里还有未到终态的轮时，整会话不得被删 —— 那可能是还在跑的一轮，
    /// 或卡在等审批（现场就有一批被 taskkill 的半死轮次）。
    #[test]
    fn prune_history_skips_sessions_with_unfinished_runs() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        let mut running = run("active-root", None);
        running.created_at_ms = 1_000;
        store.create_run(&running).unwrap();
        let mut done = run("done-root", None);
        done.created_at_ms = 1_000;
        done.status = RunStatus::Completed;
        store.create_run(&done).unwrap();

        assert_eq!(store.prune_history_before(5_000).unwrap(), 1);
        assert!(store.get_run("active-root").is_ok(), "未结束的会话不得删");
        assert!(store.get_run("done-root").is_err(), "已结束的照样过期");
    }

    /// 回归锁：`summary_keep_days` 必须真的是自己的钟，不能退化成 bool 开关 ——
    /// 退化了的话 `60` 与 `0` 完全同义，配置等于假的。
    #[test]
    fn prune_history_with_summary_cutoff_keeps_conclusions_until_their_own_cutoff() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        let mut old = run("old-root", None);
        old.created_at_ms = 1_000;
        old.status = RunStatus::Completed;
        store.create_run(&old).unwrap();
        let ws = old.workspace_root.to_string_lossy().to_string();
        store
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO workspace_session_summaries\n                 (session_root_run_id, workspace_root, latest_run_id, title, status, updated_at_ms)\n                 VALUES ('old-root', ?1, 'old-root', 'title', 0, 1000)",
                params![ws],
            )
            .unwrap();

        // 时间线 10 天（cutoff 5000）、结论 30 天（cutoff 600）：run 没了，结论还在。
        store.prune_history_with_summary_cutoff(5_000, 600).unwrap();
        assert!(store.get_run("old-root").is_err());
        assert_eq!(
            store
                .list_workspace_session_summaries(&ws, 10, None)
                .unwrap()
                .len(),
            1
        );
    }

    /// 回归锁：摘要表不得再对 runs 带外键，否则 `summary_keep_days` 根本没法实现（删 runs 会被拦）。
    #[test]
    fn session_summaries_have_no_run_foreign_key() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        let count: i64 = store
            .lock()
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM pragma_foreign_key_list('workspace_session_summaries')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 0);
    }

    /// 回归锁：`checkpoint_blobs` 按 sha256 跨 checkpoint 共享，所以删会话只删 files / checkpoints，
    /// 必然留下没人引用的内容块 —— 这些块只能靠反连接回收，否则 VACUUM 等于白重写一遍。
    #[test]
    fn gc_orphan_checkpoint_blobs_removes_only_unreferenced() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        store.create_run(&run("root", None)).unwrap();
        let conn = store.lock().unwrap();
        conn.execute_batch(
            "INSERT INTO checkpoints (checkpoint_id, run_id, workspace_root, label, created_at_ms)\n               VALUES ('cp1', 'root', '/tmp/ws', 'run', 1);\n             INSERT INTO checkpoint_blobs (sha256, size, content) VALUES ('sha-live', 1, x'00');\n             INSERT INTO checkpoint_blobs (sha256, size, content) VALUES ('sha-dead', 1, x'00');\n             INSERT INTO checkpoint_files (checkpoint_id, rel_path, state, blob_sha, size)\n               VALUES ('cp1', 'a.txt', 1, 'sha-live', 1);\n             INSERT INTO checkpoint_files (checkpoint_id, rel_path, state, blob_sha, size)\n               VALUES ('cp1', 'b.txt', 3, NULL, 0);",
        )
        .unwrap();
        drop(conn);

        // `blob_sha` 为 NULL 的 too_large 行不得让 NOT IN 整体失效（这是用 NOT EXISTS 的原因）。
        assert_eq!(store.gc_orphan_checkpoint_blobs().unwrap(), 1);
        let left: i64 = store
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM checkpoint_blobs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 1, "仍被引用的内容块不得删");
    }

    /// 回归锁：`agent_spawn_edges.child_run_id` 带 FK 指向 runs(run_id)，
    /// delete_session 必须先清掉边行，否则含子代理的会话删除必报 FOREIGN KEY constraint failed。
    #[test]
    fn delete_session_removes_agent_spawn_edges() {
        use laji_core::{
            AgentGraphStore, AgentSpawnEdge, SubagentIsolation, SubagentJobStatus, SubagentKind,
            SubagentSpawnMode,
        };

        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        store.create_run(&run("root", None)).unwrap();
        let mut child = run("sub", Some("root"));
        child.kind = RunKind::Subagent;
        child.created_at_ms = 2;
        store.create_run(&child).unwrap();
        store
            .upsert_edge(&AgentSpawnEdge {
                child_run_id: "sub".into(),
                parent_run_id: "root".into(),
                root_run_id: "root".into(),
                depth: 1,
                parent_call_id: None,
                spawn_mode: SubagentSpawnMode::Sync,
                isolation: SubagentIsolation::Handoff,
                child_workspace: None,
                kind: SubagentKind::General,
                description: None,
                task: "do it".into(),
                status: SubagentJobStatus::Completed,
                created_at_ms: 2,
                finished_at_ms: Some(3),
                delivered_at_ms: Some(4),
            })
            .unwrap();

        let deleted = store
            .delete_session("/tmp/ws", "root")
            .expect("delete session with spawn edge");
        assert_eq!(deleted, vec!["root", "sub"]);
        assert!(store.get_edge("sub").unwrap().is_none());
    }

    /// 回归锁：`list_runs_by_session` 的 `limit` 计「会话数」而非 run 条数。
    /// 长会话会把「最近 N 条 run」的窗口吃光，正是侧栏「显示 11 个 / 实际 63 个」的根因。
    #[test]
    fn list_runs_by_session_counts_sessions_not_runs() {
        let ids = |v: &[RunRecord]| v.iter().map(|r| r.run_id.clone()).collect::<Vec<_>>();
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();

        // 会话 A：8 轮且最新（长会话把窗口吃光）；B：2 轮；C：1 轮（最旧）。
        // 会话时序看各自的根 run。
        for i in 0..8 {
            let mut r = run(&format!("a{i}"), if i == 0 { None } else { Some("a0") });
            r.created_at_ms = 200 + i as i64;
            store.create_run(&r).unwrap();
        }
        for i in 0..2 {
            let mut r = run(&format!("b{i}"), if i == 0 { None } else { Some("b0") });
            r.created_at_ms = 100 + i as i64;
            store.create_run(&r).unwrap();
        }
        let mut c = run("c0", None);
        c.created_at_ms = 50;
        store.create_run(&c).unwrap();

        // 旧语义：最近 5 条 run 全落在最长的 A 里 —— 只凑出 1 个会话。
        let legacy = store.list_runs(5, false).unwrap();
        assert_eq!(legacy.len(), 5);
        assert!(legacy.iter().all(|r| r.run_id.starts_with('a')));

        // 新语义：limit 计会话数，返回该会话的全部轮次（仍按 created_at_ms 降序）。
        let one = store.list_runs_by_session(1, false).unwrap();
        assert_eq!(one.len(), 8, "最新 1 个会话的 8 轮全返回");
        assert_eq!(one.first().unwrap().run_id, "a7");
        assert_eq!(
            ids(&store.list_runs_by_session(2, false).unwrap()),
            vec!["a7", "a6", "a5", "a4", "a3", "a2", "a1", "a0", "b1", "b0"]
        );
        let all = store.list_runs_by_session(3, false).unwrap();
        assert_eq!(all.len(), 11, "8 + 2 + 1 轮全部返回");
        assert!(ids(&all).contains(&"c0".to_string()));

        // 子代理仍受 include_subagents 控制，且不占会话名额。
        let mut sub = run("sub", Some("a0"));
        sub.kind = RunKind::Subagent;
        sub.created_at_ms = 18;
        store.create_run(&sub).unwrap();
        assert!(!ids(&store.list_runs_by_session(3, false).unwrap()).contains(&"sub".to_string()));
        assert!(ids(&store.list_runs_by_session(3, true).unwrap()).contains(&"sub".to_string()));
    }

    /// 回归锁：会话窗口按 **工作区** 独立。全局共享窗口时，活跃工作区会把其它工作区
    /// （含其中置顶的）会话顶出侧栏，表现为「置顶了却看不到」。
    #[test]
    fn list_runs_by_session_window_is_per_workspace() {
        let ids = |v: &[RunRecord]| v.iter().map(|r| r.run_id.clone()).collect::<Vec<_>>();
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();

        // 工作区 A 三个会话（整体最新），工作区 B 两个会话（整体更旧）。
        for i in 0..3 {
            let mut r = run(&format!("a{i}"), None);
            r.created_at_ms = 100 + i as i64;
            store.create_run(&r).unwrap();
        }
        for i in 0..2 {
            let mut r = run(&format!("b{i}"), None);
            r.workspace_root = PathBuf::from("/tmp/other");
            r.created_at_ms = 10 + i as i64;
            store.create_run(&r).unwrap();
        }

        // 每个工作区各取 1 个：B 不会因为整体更旧而被 A 挤掉。
        assert_eq!(
            ids(&store.list_runs_by_session(1, false).unwrap()),
            vec!["a2", "b1"]
        );
    }

    /// 回归锁：窗口按「会话里最新一轮」排名。分叉出来的会话根可能很旧，
    /// 但刚刚还在聊——不能因为根老就被挤出侧栏（表现为最近里完全看不到）。
    #[test]
    fn list_runs_by_session_ranks_by_latest_turn_not_root() {
        let ids = |v: &[RunRecord]| v.iter().map(|r| r.run_id.clone()).collect::<Vec<_>>();
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();

        // 老会话：根很旧，但刚刚又聊了一轮。
        let mut old_root = run("old0", None);
        old_root.created_at_ms = 10;
        store.create_run(&old_root).unwrap();
        let mut old_tail = run("old1", Some("old0"));
        old_tail.created_at_ms = 1_000;
        store.create_run(&old_tail).unwrap();
        // 新会话：根比老会话的根新，但整体已经沉了。
        let mut fresh = run("fresh0", None);
        fresh.created_at_ms = 500;
        store.create_run(&fresh).unwrap();

        assert_eq!(
            ids(&store.list_runs_by_session(1, false).unwrap()),
            vec!["old1", "old0"]
        );
        assert_eq!(
            ids(&store.list_runs_by_session(2, false).unwrap()),
            vec!["old1", "fresh0", "old0"]
        );
    }

    /// 回归锁：`session_limit == 0` = 不设窗口，侧栏能拿到全部会话。
    /// 曾经的硬上限让超过窗口的旧会话（以及它的置顶）在列表里彻底消失。
    #[test]
    fn list_runs_by_session_zero_is_unbounded() {
        let ids = |v: &[RunRecord]| v.iter().map(|r| r.run_id.clone()).collect::<Vec<_>>();
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();

        for i in 0..5 {
            let mut r = run(&format!("a{i}"), None);
            r.created_at_ms = 100 + i as i64;
            store.create_run(&r).unwrap();
        }
        let mut other = run("b0", None);
        other.workspace_root = PathBuf::from("/tmp/other");
        other.created_at_ms = 10;
        store.create_run(&other).unwrap();

        // 窗口按工作区独立：2 + 1 = 3；不设窗口时全部 6 条都回来。
        assert_eq!(store.list_runs_by_session(2, false).unwrap().len(), 3);
        assert_eq!(store.list_runs_by_session(0, false).unwrap().len(), 6);
        assert!(ids(&store.list_runs_by_session(0, false).unwrap()).contains(&"b0".to_string()));
    }

    #[test]
    fn subagent_runs_are_hidden_by_default_and_todos_roundtrip() {
        use laji_core::TodoStatus;
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        store.create_run(&run("root", None)).unwrap();
        let mut child = run("child", Some("root"));
        child.kind = RunKind::Subagent;
        child.created_at_ms = 2;
        store.create_run(&child).unwrap();

        let visible = store.list_runs(10, false).unwrap();
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].run_id, "root");
        let all = store.list_runs(10, true).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].run_id, "child");
        assert_eq!(store.get_run("child").unwrap().kind, RunKind::Subagent);

        assert!(store.get_run("root").unwrap().todos.is_empty());
        let todos = vec![
            TodoItem {
                id: "1".into(),
                content: "read".into(),
                status: TodoStatus::Completed,
            },
            TodoItem {
                id: "2".into(),
                content: "edit".into(),
                status: TodoStatus::InProgress,
            },
        ];
        store.update_run_todos("root", &todos).unwrap();
        assert_eq!(store.get_run("root").unwrap().todos, todos);
        assert!(store.update_run_todos("nope", &todos).is_err());
    }

    #[test]
    fn migrate_is_idempotent_and_records_versions() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        store.migrate().unwrap();
        let conn = store.lock().unwrap();
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM schema_migrations", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n as usize, MIGRATIONS.len());
    }

    #[test]
    fn index_migrations_apply_to_a_separate_connection() {
        let mut conn = Connection::open_in_memory().unwrap();
        run_migrations(&mut conn, INDEX_MIGRATIONS).unwrap();
        run_migrations(&mut conn, INDEX_MIGRATIONS).unwrap();
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name LIKE 'index_%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        // 不要数总数：003 的 6 张表被 004/005 扩到 10 张，计数断言就一直红着。
        // 这里锁的是「三套迁移都真的落库了」这个语义。
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name LIKE 'index_%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(n >= 6, "index 迁移未落库：只有 {n} 张 index_* 表");
        for table in [
            "index_files",
            "index_symbols",
            "index_symbol_mentions",
            "index_ann_snapshots",
        ] {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name = ?1",
                    params![table],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(exists, 1, "{table} 没建出来");
        }
    }

    #[test]
    fn run_roundtrip_with_parent_and_approval_mode() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        store.create_run(&run("r1", None)).unwrap();
        store.create_run(&run("r2", Some("r1"))).unwrap();
        let r2 = store.get_run("r2").unwrap();
        assert_eq!(r2.parent_run_id.as_deref(), Some("r1"));
        assert_eq!(r2.approval_mode, ApprovalMode::Auto);
    }

    #[test]
    fn events_seq_and_unfinished() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        store.create_run(&run("r1", None)).unwrap();
        assert_eq!(store.last_event_seq("r1").unwrap(), 0);
        for seq in 1..=3 {
            store
                .append_event(&StoredRunEvent {
                    run_id: "r1".into(),
                    event_seq: seq,
                    timestamp_ms: 2,
                    payload_json: "{}".into(),
                })
                .unwrap();
        }
        assert_eq!(store.last_event_seq("r1").unwrap(), 3);
        assert_eq!(store.list_events("r1", 1).unwrap().len(), 2);
        assert_eq!(store.list_unfinished_runs().unwrap().len(), 1);
        store.update_run_status("r1", RunStatus::Completed).unwrap();
        assert!(store.list_unfinished_runs().unwrap().is_empty());
    }

    #[test]
    fn usage_metadata_migration_preserves_unknown_values_and_records_explicit_misses() {
        let store = SqliteStore::open_in_memory().unwrap();
        let before_usage_metadata = MIGRATIONS.partition_point(|(version, _)| *version < 24);
        run_migrations(
            &mut store.lock().unwrap(),
            &MIGRATIONS[..before_usage_metadata],
        )
        .unwrap();
        store.create_run(&run("r1", None)).unwrap();
        store.lock().unwrap().execute(
            "INSERT INTO usage (run_id, provider, model_id, input_tokens, ts_ms) VALUES ('r1', 'mock', 'mock', 100, 1)",
            [],
        ).unwrap();
        store.migrate().unwrap();
        store.record_usage(&UsageRecord {
            run_id: "r1".into(),
            provider: "mock".into(),
            model_id: "mock".into(),
            input_tokens: 110,
            cache_read_reported: Some(true),
            input_estimated: Some(false),
            call_kind: Some("agent".into()),
            ts_ms: 2,
            ..UsageRecord::default()
        }).unwrap();

        let conn = store.lock().unwrap();
        let read = |ts: i64| -> (u32, Option<bool>, Option<bool>, Option<String>) {
            conn.query_row(
                "SELECT cache_read_tokens, cache_read_reported, input_estimated, call_kind FROM usage WHERE ts_ms = ?1",
                [ts],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            ).unwrap()
        };
        assert_eq!(read(1), (0, None, None, None));
        assert_eq!(read(2), (0, Some(true), Some(false), Some("agent".into())));
    }

    #[test]
    fn usage_rows_aggregate_by_day_model_and_run_with_filters() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        store.create_run(&run("r1", None)).unwrap();
        let mut other = run("r2", None);
        other.workspace_root = PathBuf::from("/tmp/other");
        store.create_run(&other).unwrap();
        // 2026-01-01T00:00:00Z 与次日各一条；r2 在另一 workspace。
        let day1 = 1_767_225_600_000i64;
        let day2 = day1 + 86_400_000;
        let rec = |run_id: &str,
                   profile: &str,
                   model: &str,
                   ts: i64,
                   input: u32,
                   cost: u64,
                   cached: bool| {
            UsageRecord {
                run_id: run_id.into(),
                profile: profile.into(),
                provider: "openai_compatible".into(),
                model_id: model.into(),
                input_tokens: input,
                output_tokens: 10,
                cache_read_tokens: input / 2,
                cost_usd_micros: cost,
                cached,
                ts_ms: ts,
                ..UsageRecord::default()
            }
        };
        store
            .record_usage(&rec("r1", "main", "gpt-4o-mini", day1, 100, 30, false))
            .unwrap();
        store
            .record_usage(&rec(
                "r1",
                "cheap",
                "deepseek-chat",
                day1 + 1000,
                200,
                20,
                false,
            ))
            .unwrap();
        store
            .record_usage(&rec("r1", "main", "gpt-4o-mini", day2, 0, 0, true))
            .unwrap();
        store
            .record_usage(&rec("r2", "main", "gpt-4o-mini", day2, 50, 5, false))
            .unwrap();

        let (rows, totals) = store.query_usage(&UsageQuery::default()).unwrap();
        assert_eq!(rows.len(), 2, "{rows:?}");
        assert_eq!(rows[0].key, "2026-01-01");
        assert_eq!(rows[0].calls, 2);
        assert_eq!(rows[0].input_tokens, 300);
        assert_eq!(rows[0].cache_read_tokens, 150);
        assert_eq!(rows[0].cost_usd_micros, 50);
        assert_eq!(rows[0].profile, "cheap,main");
        assert_eq!(rows[0].model_id, "deepseek-chat,gpt-4o-mini");
        assert_eq!(rows[1].key, "2026-01-02");
        assert_eq!(rows[1].cached_calls, 1);
        assert_eq!(rows[1].runs, 2);
        assert_eq!(totals.calls, 4);
        assert_eq!(totals.runs, 2, "runs de-duplicated across groups");
        assert_eq!(totals.cost_usd_micros, 55);
        assert_eq!((totals.first_ts_ms, totals.last_ts_ms), (day1, day2));

        let (rows, totals) = store
            .query_usage(&UsageQuery {
                group_by: UsageGroupBy::Model,
                workspace_root: Some("/tmp/ws".into()),
                ..Default::default()
            })
            .unwrap();
        let keys: Vec<_> = rows.iter().map(|r| r.key.as_str()).collect();
        assert_eq!(
            keys,
            vec![
                "openai_compatible/deepseek-chat",
                "openai_compatible/gpt-4o-mini"
            ]
        );
        assert_eq!(rows[1].calls, 2, "r2 (other workspace) excluded");
        assert_eq!(totals.runs, 1);

        let (rows, _) = store
            .query_usage(&UsageQuery {
                group_by: UsageGroupBy::Run,
                since_ms: Some(day2),
                until_ms: Some(day2),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|r| r.last_ts_ms == day2));

        let (rows, totals) = store
            .query_usage(&UsageQuery {
                since_ms: Some(day2 + 1),
                ..Default::default()
            })
            .unwrap();
        assert!(rows.is_empty());
        assert_eq!(totals, UsageRow::default());
    }

    #[test]
    fn model_cache_respects_ttl_and_prunes_expired() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        store
            .model_cache_put("k1", "main", "hello", 1_000, 2_000)
            .unwrap();
        assert_eq!(
            store.model_cache_get("k1", 1_500).unwrap().as_deref(),
            Some("hello")
        );
        assert_eq!(
            store.model_cache_get("k1", 2_000).unwrap(),
            None,
            "expired at boundary"
        );
        assert_eq!(store.model_cache_get("nope", 0).unwrap(), None);
        // 写入时清理过期行；覆盖同 key。
        store
            .model_cache_put("k2", "main", "second", 3_000, 4_000)
            .unwrap();
        let conn = store.lock().unwrap();
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM model_cache", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1);
        drop(conn);
        store
            .model_cache_put("k2", "main", "third", 3_500, 4_500)
            .unwrap();
        assert_eq!(
            store.model_cache_get("k2", 3_600).unwrap().as_deref(),
            Some("third")
        );
    }

    #[test]
    fn update_run_model_persists_fallback_target() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        store.create_run(&run("r1", None)).unwrap();
        let mut m = ModelConfig::direct("anthropic", "claude-x", "");
        m.profile = "cheap".into();
        store.update_run_model("r1", &m).unwrap();
        let got = store.get_run("r1").unwrap().model;
        assert_eq!(got.profile, "cheap");
        assert_eq!(got.model_id, "claude-x");
        assert!(store.update_run_model("nope", &m).is_err());
    }

    #[test]
    fn duplicate_seq_is_rejected() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        store.create_run(&run("r1", None)).unwrap();
        let ev = StoredRunEvent {
            run_id: "r1".into(),
            event_seq: 1,
            timestamp_ms: 2,
            payload_json: "{}".into(),
        };
        store.append_event(&ev).unwrap();
        assert!(store.append_event(&ev).is_err());
    }

    #[test]
    fn workspace_session_summaries_upsert_list_and_exclude() {
        use laji_core::WorkspaceSessionSummary;

        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        store.create_run(&run("run-a2", None)).unwrap();
        store.create_run(&run("run-b1", None)).unwrap();

        let mut s1 = WorkspaceSessionSummary {
            session_root_run_id: "sess-a".into(),
            workspace_root: "/tmp/ws".into(),
            latest_run_id: "run-a2".into(),
            title: "fix sidebar".into(),
            status: RunStatus::Completed,
            files_changed: vec!["src/a.rs".into()],
            outcome_excerpt: "done".into(),
            turn_count: 2,
            updated_at_ms: 100,
            conclusion: None,
            coverage_json: None,
            coverage_note: None,
            title_discriminator: None,
        };
        let s2 = WorkspaceSessionSummary {
            session_root_run_id: "sess-b".into(),
            workspace_root: "/tmp/ws".into(),
            latest_run_id: "run-b1".into(),
            title: "waf ui".into(),
            status: RunStatus::Completed,
            files_changed: vec![],
            outcome_excerpt: "shipped".into(),
            turn_count: 1,
            updated_at_ms: 200,
            conclusion: None,
            coverage_json: None,
            coverage_note: None,
            title_discriminator: None,
        };
        store.upsert_workspace_session_summary(&s1).unwrap();
        store.upsert_workspace_session_summary(&s2).unwrap();

        let listed = store
            .list_workspace_session_summaries("/tmp/ws", 8, None)
            .unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].session_root_run_id, "sess-b");

        s1.latest_run_id = "run-a3".into();
        s1.updated_at_ms = 300;
        store.create_run(&run("run-a3", None)).unwrap();
        store.upsert_workspace_session_summary(&s1).unwrap();
        let listed = store
            .list_workspace_session_summaries("/tmp/ws", 8, None)
            .unwrap();
        assert_eq!(listed[0].session_root_run_id, "sess-a");
        assert_eq!(listed[0].latest_run_id, "run-a3");

        let excluded = store
            .list_workspace_session_summaries("/tmp/ws", 8, Some("sess-a"))
            .unwrap();
        assert_eq!(excluded.len(), 1);
        assert_eq!(excluded[0].session_root_run_id, "sess-b");
    }

    #[test]
    fn memory_candidates_migration_applies_incrementally() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        let n: i64 = {
            let conn = store.lock().unwrap();
            conn.query_row("SELECT MAX(version) FROM schema_migrations", [], |r| {
                r.get(0)
            })
            .unwrap()
        };
        assert_eq!(n as usize, MIGRATIONS.len());
        // 幂等：再跑一次不报错、版本数不变。
        store.migrate().unwrap();
    }

    fn candidate(key: &str, evidence: Vec<Evidence>) -> MemoryProfileCandidate {
        MemoryProfileCandidate {
            id: 0,
            candidate_key: key.into(),
            namespace: "default".into(),
            content: format!("content-{key}"),
            kind: "fact".into(),
            scope: "global".into(),
            confidence: 0.5,
            source: "rule".into(),
            lane: "queue".into(),
            status: "pending".into(),
            rationale: None,
            evidence,
            evidence_count: 0,
            seen_count: 1,
            source_session_id: None,
            promoted_entry_id: None,
            supersedes: None,
            reject_reason: None,
            induction_run_id: None,
            created_at_ms: 1,
            updated_at_ms: 1,
            decided_at_ms: None,
        }
    }

    fn ev(session: &str, line: &str, ts: i64) -> Evidence {
        Evidence {
            session_id: session.into(),
            summary_line: line.into(),
            ts,
        }
    }

    #[test]
    fn candidate_insert_is_idempotent_and_merges_evidence() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        let mut c = candidate("k1", vec![ev("s1", "l1", 1)]);
        let id1 = store.insert_or_bump_candidate(&c).unwrap();
        c.evidence = vec![ev("s1", "l1", 1), ev("s2", "l2", 2)];
        c.updated_at_ms = 5;
        let id2 = store.insert_or_bump_candidate(&c).unwrap();
        assert_eq!(id1, id2);
        let list = store.list_candidates(None, "pending", 10).unwrap();
        assert_eq!(list.len(), 1, "same key must not create a second row");
        assert_eq!(list[0].seen_count, 2);
        assert_eq!(
            list[0].evidence.len(),
            2,
            "duplicate evidence must be merged"
        );
        assert_eq!(list[0].updated_at_ms, 5);
    }

    #[test]
    fn candidate_decide_and_supersede() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        let a = store
            .insert_or_bump_candidate(&candidate("ka", vec![]))
            .unwrap();
        let b = store
            .insert_or_bump_candidate(&candidate("kb", vec![]))
            .unwrap();
        assert!(store
            .decide_candidate(a, "accepted", Some("entry-1"), None, 100)
            .unwrap());
        let accepted = store.list_candidates(None, "accepted", 10).unwrap();
        assert_eq!(accepted.len(), 1);
        assert_eq!(accepted[0].promoted_entry_id.as_deref(), Some("entry-1"));
        assert_eq!(accepted[0].decided_at_ms, Some(100));
        assert!(store.mark_candidate_superseded(a, b, 200).unwrap());
        let sup = store.list_candidates(None, "superseded", 10).unwrap();
        assert_eq!(sup.len(), 1);
        assert_eq!(sup[0].supersedes, Some(b));
        assert!(!store
            .decide_candidate(9999, "rejected", None, Some("nope"), 300)
            .unwrap());
    }

    #[test]
    fn summary_extension_columns_write_read_and_null() {
        use laji_core::WorkspaceSessionSummary;
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        store.create_run(&run("run-x1", None)).unwrap();
        let s = WorkspaceSessionSummary {
            session_root_run_id: "sess-x".into(),
            workspace_root: "/tmp/wsx".into(),
            latest_run_id: "run-x1".into(),
            title: "t".into(),
            status: RunStatus::Completed,
            files_changed: vec![],
            outcome_excerpt: "e".into(),
            turn_count: 1,
            updated_at_ms: 10,
            conclusion: None,
            coverage_json: None,
            coverage_note: None,
            title_discriminator: None,
        };
        store.upsert_workspace_session_summary(&s).unwrap();
        // 老库语义：扩展列为 NULL 时读回 None 且不 panic。
        let listed = store
            .list_workspace_session_summaries("/tmp/wsx", 8, None)
            .unwrap();
        assert_eq!(listed[0].conclusion, None);
        assert_eq!(listed[0].title_discriminator, None);
        {
            let conn = store.lock().unwrap();
            conn.execute(
                "UPDATE workspace_session_summaries
                 SET conclusion = ?1, coverage_json = ?2, coverage_note = ?3, title_discriminator = ?4
                 WHERE session_root_run_id = 'sess-x'",
                rusqlite::params![Some("c"), Some("[1,2]"), Some("n"), Some("d")],
            )
            .unwrap();
        }
        let listed = store
            .list_workspace_session_summaries("/tmp/wsx", 8, None)
            .unwrap();
        assert_eq!(listed[0].conclusion.as_deref(), Some("c"));
        assert_eq!(listed[0].coverage_json.as_deref(), Some("[1,2]"));
        assert_eq!(listed[0].coverage_note.as_deref(), Some("n"));
        assert_eq!(listed[0].title_discriminator.as_deref(), Some("d"));
    }

    #[test]
    fn induction_watermark_upserts_and_reads_back() {
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        // 从未跑过 = None（调用方按「从未跑过」处理，不是错误）。
        assert_eq!(store.induction_watermark("/tmp/ws-h").unwrap(), None);
        store
            .set_induction_watermark("/tmp/ws-h", 111, 2, 222, 333)
            .unwrap();
        assert_eq!(
            store.induction_watermark("/tmp/ws-h").unwrap(),
            Some((111, 2, 222))
        );
        // 同 key 再写 = UPSERT，不产生第二行。
        store
            .set_induction_watermark("/tmp/ws-h", 999, 1, 222, 444)
            .unwrap();
        assert_eq!(
            store.induction_watermark("/tmp/ws-h").unwrap(),
            Some((999, 1, 222))
        );
        // 工作区之间互不干扰。
        assert_eq!(store.induction_watermark("/tmp/other").unwrap(), None);
    }

    #[test]
    fn induction_workspaces_list_sessions_and_delete_candidates() {
        use laji_core::WorkspaceSessionSummary;
        let store = SqliteStore::open_in_memory().unwrap();
        store.migrate().unwrap();
        assert!(store.list_induction_workspaces(8).unwrap().is_empty());

        for (index, (workspace, updated)) in
            [("/tmp/ws-a", 10), ("/tmp/ws-b", 20), ("/tmp/ws-a", 30)]
                .into_iter()
                .enumerate()
        {
            let run_id = format!("run-{index}");
            store.create_run(&run(&run_id, None)).unwrap();
            let summary = WorkspaceSessionSummary {
                session_root_run_id: format!("sess-{index}"),
                workspace_root: workspace.into(),
                latest_run_id: run_id,
                title: "t".into(),
                status: RunStatus::Completed,
                files_changed: vec![],
                outcome_excerpt: "e".into(),
                turn_count: 1,
                updated_at_ms: updated,
                conclusion: None,
                coverage_json: None,
                coverage_note: None,
                title_discriminator: None,
            };
            store.upsert_workspace_session_summary(&summary).unwrap();
        }

        let listed = store.list_induction_workspaces(8).unwrap();
        assert_eq!(
            listed,
            vec![("/tmp/ws-a".to_string(), 2), ("/tmp/ws-b".to_string(), 1)],
            "按最近活动降序，且同工作区会话数合并"
        );

        let first = store
            .insert_or_bump_candidate(&candidate("k-del", vec![]))
            .unwrap();
        let second = store
            .insert_or_bump_candidate(&candidate("k-del-2", vec![]))
            .unwrap();
        store.delete_candidates(&[first, second]).unwrap();
        assert!(store
            .list_candidates(None, "pending", 10)
            .unwrap()
            .is_empty());
        // 空列表是 no-op，不是错误。
        store.delete_candidates(&[]).unwrap();
    }
}
