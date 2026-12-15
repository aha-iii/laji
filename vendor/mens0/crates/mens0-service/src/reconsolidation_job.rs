//! recall 触发的再巩固：写 audit + 落库 Strengthen。

use mens0_contract::{RecallCue, RecallPlan, SemanticEntry};
use mens0_core::{apply_reconsolidation_ops, recall_reinforcement_ops};
use mens0_ports::MemoryRepository;
use uuid::Uuid;

/// 再巩固任务配置（来自 `[memory].reconsolidation_on_recall`）。
#[derive(Debug, Clone, Copy)]
pub struct ReconsolidationJob {
    pub on_recall: bool,
}

impl Default for ReconsolidationJob {
    fn default() -> Self {
        Self { on_recall: true }
    }
}

impl ReconsolidationJob {
    pub fn apply_after_recall(
        &self,
        repo: &dyn MemoryRepository,
        cue: &RecallCue,
        plan: &RecallPlan,
    ) -> mens0_contract::MemoryResult<()> {
        let mut entries: Vec<SemanticEntry> = plan.semantic.iter()
            .filter(|entry| entry.workspace_id == cue.workspace_id)
            .cloned()
            .collect();
        let ops = recall_reinforcement_ops(&entries);
        let applied = apply_reconsolidation_ops(&ops, &mut entries);
        if applied == 0 {
            return Ok(());
        }
        for e in &entries {
            repo.update_semantic_entry(e)?;
        }
        let ops_json =
            serde_json::to_string(&ops).map_err(|e| mens0_contract::MemoryError(e.to_string()))?;
        let now = now_ms();
        repo.insert_reconsolidation_event(
            &Uuid::new_v4().to_string(),
            &cue.workspace_id,
            "recall",
            &cue.user_prompt,
            &ops_json,
            now,
        )?;
        Ok(())
    }
}

fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
