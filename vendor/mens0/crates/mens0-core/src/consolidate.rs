use mens0_contract::SemanticEntry;

use crate::decay::apply_decay;

/// 对 workspace 内 semantic 应用时间衰减，更新 `effective_weight`（纯函数）。
pub fn apply_temporal_decay(
    entries: &mut [SemanticEntry],
    now_ms: i64,
    half_life_days: f32,
) -> usize {
    if half_life_days <= 0.0 {
        return 0;
    }
    let mut updated = 0usize;
    for e in entries {
        if e.revoked {
            continue;
        }
        let age_ms = (now_ms - e.created_at_ms).max(0) as f32;
        let age_days = age_ms / (86_400_000.0);
        let decayed_base = apply_decay(e.base_weight, age_days, half_life_days);
        let new_eff = decayed_base * e.confidence;
        if (new_eff - e.effective_weight).abs() > 0.0001 {
            e.effective_weight = new_eff;
            updated += 1;
        }
    }
    updated
}

/// 同 workspace 内完全重复 content：保留最新 `created_at_ms`，返回应 revoke 的旧 id。
pub fn duplicate_semantic_ids_to_revoke(entries: &[SemanticEntry]) -> Vec<String> {
    use std::collections::{HashMap, HashSet};
    let mut newest: HashMap<String, (i64, String)> = HashMap::new();
    for e in entries {
        if e.revoked {
            continue;
        }
        let key = format!(
            "{}::{}",
            e.workspace_id,
            e.content.trim().to_ascii_lowercase()
        );
        match newest.get_mut(&key) {
            Some((ts, id)) => {
                if e.created_at_ms > *ts {
                    *ts = e.created_at_ms;
                    *id = e.id.clone();
                }
            }
            None => {
                newest.insert(key, (e.created_at_ms, e.id.clone()));
            }
        }
    }
    let keep: HashSet<String> = newest.values().map(|(_, id)| id.clone()).collect();
    entries
        .iter()
        .filter(|e| !e.revoked && !keep.contains(&e.id))
        .map(|e| e.id.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use mens0_contract::MemorySource;

    fn entry(id: &str, content: &str, created: i64) -> SemanticEntry {
        SemanticEntry {
            id: id.into(),
            workspace_id: "ws".into(),
            content: content.into(),
            source: MemorySource::UserConfirmed,
            confidence: 1.0,
            base_weight: 1.0,
            effective_weight: 1.0,
            recall_count: 0,
            provenance: Default::default(),
            last_recalled_ms: 0,
            created_at_ms: created,
            supersedes: None,
            revoked: false,
        }
    }

    #[test]
    fn dedupe_keeps_newest() {
        let entries = vec![entry("a", "same", 100), entry("b", "same", 200)];
        let revoke = duplicate_semantic_ids_to_revoke(&entries);
        assert_eq!(revoke, vec!["a".to_string()]);
    }
}
