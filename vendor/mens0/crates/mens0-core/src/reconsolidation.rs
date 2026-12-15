use mens0_contract::{ReconsolidationOp, ReconsolidationOpKind, SemanticEntry};

/// recall 命中条目：轻量 Strengthen（再巩固入口）。
pub fn recall_reinforcement_ops(entries: &[SemanticEntry]) -> Vec<ReconsolidationOp> {
    entries
        .iter()
        .map(|e| ReconsolidationOp {
            kind: ReconsolidationOpKind::Strengthen,
            target_entry_id: Some(e.id.clone()),
            new_content: None,
            delta_confidence: 0.02,
        })
        .collect()
}

/// 应用再巩固 op 到内存中的 semantic 列表（纯函数；持久化由 service 写回 store）。
pub fn apply_reconsolidation_ops(
    ops: &[ReconsolidationOp],
    entries: &mut [SemanticEntry],
) -> usize {
    let mut applied = 0usize;
    for op in ops {
        let Some(target_id) = op.target_entry_id.as_deref() else {
            continue;
        };
        let Some(entry) = entries.iter_mut().find(|e| e.id == target_id) else {
            continue;
        };
        match op.kind {
            ReconsolidationOpKind::Strengthen => {
                entry.confidence = (entry.confidence + op.delta_confidence).min(1.0);
                entry.base_weight = (entry.base_weight + 0.05).min(2.0);
                entry.effective_weight = entry.base_weight * entry.confidence;
                applied += 1;
            }
            ReconsolidationOpKind::MergeToSemantic => {
                if let Some(new_content) = op.new_content.as_deref() {
                    entry.content = new_content.to_string();
                    entry.source = mens0_contract::MemorySource::Reconsolidation;
                    applied += 1;
                }
            }
            ReconsolidationOpKind::ProposeSupersede => {
                entry.effective_weight *= 0.5;
                applied += 1;
            }
        }
    }
    applied
}
