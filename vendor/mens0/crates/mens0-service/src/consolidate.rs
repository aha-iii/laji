//! 巩固任务：衰减刷新、重复 semantic 抑制。

use mens0_config::MemorySection;
use mens0_core::{apply_temporal_decay, duplicate_semantic_ids_to_revoke};
use mens0_ports::MemoryRepository;

/// 单 workspace 巩固结果（可观测）。
#[derive(Debug, Clone, Default)]
pub struct ConsolidateReport {
    pub decay_updates: usize,
    pub revoked_duplicates: usize,
}

pub fn consolidate_workspace(
    repo: &dyn MemoryRepository,
    workspace_id: &str,
    memory: &MemorySection,
    now_ms: i64,
) -> mens0_contract::MemoryResult<ConsolidateReport> {
    let meta = repo.get_workspace_meta(workspace_id)?;
    if meta.sessions_since_consolidate < memory.consolidate_min_sessions {
        return Ok(ConsolidateReport::default());
    }
    let interval_ms = (memory.consolidate_interval_hours as i64) * 3_600_000;
    if meta.last_consolidate_ms > 0 && now_ms - meta.last_consolidate_ms < interval_ms {
        return Ok(ConsolidateReport::default());
    }

    let mut entries: Vec<_> = repo.list_semantic_active(workspace_id)?.into_iter()
        .filter(|entry| entry.workspace_id == workspace_id)
        .collect();
    let decay_updates = apply_temporal_decay(&mut entries, now_ms, memory.decay_half_life_days);
    for e in &entries {
        repo.update_semantic_entry(e)?;
    }

    let dup_ids = duplicate_semantic_ids_to_revoke(&entries);
    let mut revoked_duplicates = 0usize;
    for id in dup_ids {
        if repo.revoke_semantic(&id)? {
            revoked_duplicates += 1;
        }
    }

    repo.mark_consolidated(workspace_id, now_ms)?;
    Ok(ConsolidateReport {
        decay_updates,
        revoked_duplicates,
    })
}

pub fn consolidate_all_due(
    repo: &dyn MemoryRepository,
    memory: &MemorySection,
    now_ms: i64,
) -> mens0_contract::MemoryResult<Vec<(String, ConsolidateReport)>> {
    let mut out = Vec::new();
    for ws in repo.list_tracked_workspace_ids()? {
        let report = consolidate_workspace(repo, &ws, memory, now_ms)?;
        if report.decay_updates > 0 || report.revoked_duplicates > 0 {
            out.push((ws, report));
        }
    }
    Ok(out)
}
