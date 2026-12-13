//! [`AgentGraphStore`] SQLite 实现。

use laji_core::{
    AgentError, AgentGraphStore, AgentResult, AgentSpawnEdge, SubagentIsolation, SubagentJobStatus,
    SubagentKind, SubagentSpawnMode,
};
use rusqlite::{params, OptionalExtension};

use crate::store_err;
use crate::SqliteStore;

impl AgentGraphStore for SqliteStore {
    fn upsert_edge(&self, edge: &AgentSpawnEdge) -> AgentResult<()> {
        let conn = self.conn.lock().map_err(store_err)?;
        conn.execute(
            "INSERT INTO agent_spawn_edges (
                child_run_id, parent_run_id, root_run_id, depth, parent_call_id,
                spawn_mode, isolation, child_workspace, kind, description, task, status,
                created_at_ms, finished_at_ms, delivered_at_ms
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)
             ON CONFLICT(child_run_id) DO UPDATE SET
                status = excluded.status,
                finished_at_ms = excluded.finished_at_ms,
                delivered_at_ms = excluded.delivered_at_ms",
            params![
                edge.child_run_id,
                edge.parent_run_id,
                edge.root_run_id,
                edge.depth,
                edge.parent_call_id,
                edge.spawn_mode.as_str(),
                edge.isolation.as_str(),
                edge.child_workspace,
                edge.kind.as_str(),
                edge.description,
                edge.task,
                job_status_str(edge.status),
                edge.created_at_ms,
                edge.finished_at_ms,
                edge.delivered_at_ms,
            ],
        )
        .map_err(store_err)?;
        Ok(())
    }

    fn update_status(
        &self,
        child_run_id: &str,
        status: SubagentJobStatus,
        finished_at_ms: Option<i64>,
    ) -> AgentResult<()> {
        let conn = self.conn.lock().map_err(store_err)?;
        update_job_status(&conn, child_run_id, status, finished_at_ms)
    }

    fn mark_delivered(&self, child_run_id: &str, delivered_at_ms: i64) -> AgentResult<()> {
        let conn = self.conn.lock().map_err(store_err)?;
        conn.execute(
            "UPDATE agent_spawn_edges SET delivered_at_ms = ?1 WHERE child_run_id = ?2",
            params![delivered_at_ms, child_run_id],
        )
        .map_err(store_err)?;
        Ok(())
    }

    fn get_edge(&self, child_run_id: &str) -> AgentResult<Option<AgentSpawnEdge>> {
        let conn = self.conn.lock().map_err(store_err)?;
        conn.query_row(
            "SELECT child_run_id, parent_run_id, root_run_id, depth, parent_call_id,
                    spawn_mode, isolation, child_workspace, kind, description, task, status,
                    created_at_ms, finished_at_ms, delivered_at_ms
             FROM agent_spawn_edges WHERE child_run_id = ?1",
            params![child_run_id],
            row_to_edge,
        )
        .optional()
        .map_err(store_err)
    }

    fn list_children(&self, parent_run_id: &str) -> AgentResult<Vec<AgentSpawnEdge>> {
        let conn = self.conn.lock().map_err(store_err)?;
        let mut stmt = conn
            .prepare(
                "SELECT child_run_id, parent_run_id, root_run_id, depth, parent_call_id,
                        spawn_mode, isolation, child_workspace, kind, description, task, status,
                        created_at_ms, finished_at_ms, delivered_at_ms
                 FROM agent_spawn_edges WHERE parent_run_id = ?1 ORDER BY created_at_ms ASC",
            )
            .map_err(store_err)?;
        let rows = stmt
            .query_map(params![parent_run_id], row_to_edge)
            .map_err(store_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(store_err)
    }

    fn count_active_detached(&self, parent_run_id: &str) -> AgentResult<u32> {
        let conn = self.conn.lock().map_err(store_err)?;
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM agent_spawn_edges
                 WHERE parent_run_id = ?1 AND spawn_mode = 'detached'
                   AND status IN ('pending', 'running', 'suspended')",
                params![parent_run_id],
                |r| r.get(0),
            )
            .map_err(store_err)?;
        Ok(n.max(0) as u32)
    }
}

pub(crate) fn update_job_status(
    conn: &rusqlite::Connection,
    child_run_id: &str,
    status: SubagentJobStatus,
    finished_at_ms: Option<i64>,
) -> AgentResult<()> {
    conn.execute(
        "UPDATE agent_spawn_edges SET status = ?1, finished_at_ms = COALESCE(?2, finished_at_ms)
         WHERE child_run_id = ?3",
        params![job_status_str(status), finished_at_ms, child_run_id],
    )
    .map_err(store_err)?;
    Ok(())
}

fn job_status_str(s: SubagentJobStatus) -> &'static str {
    match s {
        SubagentJobStatus::Pending => "pending",
        SubagentJobStatus::Running => "running",
        SubagentJobStatus::Suspended => "suspended",
        SubagentJobStatus::Completed => "completed",
        SubagentJobStatus::Failed => "failed",
        SubagentJobStatus::Cancelled => "cancelled",
    }
}

fn parse_job_status(s: &str) -> SubagentJobStatus {
    match s {
        "pending" => SubagentJobStatus::Pending,
        "running" => SubagentJobStatus::Running,
        "suspended" => SubagentJobStatus::Suspended,
        "completed" => SubagentJobStatus::Completed,
        "failed" => SubagentJobStatus::Failed,
        "cancelled" => SubagentJobStatus::Cancelled,
        _ => SubagentJobStatus::Running,
    }
}

fn parse_spawn_mode(s: &str) -> SubagentSpawnMode {
    match s {
        "detached" => SubagentSpawnMode::Detached,
        _ => SubagentSpawnMode::Sync,
    }
}

fn parse_isolation(s: &str) -> SubagentIsolation {
    match s {
        "fork" => SubagentIsolation::Fork,
        "worktree" => SubagentIsolation::Worktree,
        "fork_worktree" => SubagentIsolation::ForkWorktree,
        "remote" => SubagentIsolation::Remote,
        _ => SubagentIsolation::Handoff,
    }
}

fn parse_kind(s: &str) -> SubagentKind {
    match s {
        "general" => SubagentKind::General,
        _ => SubagentKind::Explore,
    }
}

fn row_to_edge(row: &rusqlite::Row<'_>) -> rusqlite::Result<AgentSpawnEdge> {
    Ok(AgentSpawnEdge {
        child_run_id: row.get(0)?,
        parent_run_id: row.get(1)?,
        root_run_id: row.get(2)?,
        depth: row.get::<_, i64>(3)? as u32,
        parent_call_id: row.get(4)?,
        spawn_mode: parse_spawn_mode(&row.get::<_, String>(5)?),
        isolation: parse_isolation(&row.get::<_, String>(6)?),
        child_workspace: row.get(7)?,
        kind: parse_kind(&row.get::<_, String>(8)?),
        description: row.get(9)?,
        task: row.get(10)?,
        status: parse_job_status(&row.get::<_, String>(11)?),
        created_at_ms: row.get(12)?,
        finished_at_ms: row.get(13)?,
        delivered_at_ms: row.get(14)?,
    })
}
