//! 多跳图扩展：从 query 命中实体 → 邻接实体 → 关联 semantic id。

use crate::graph_index::{entities_from_text, EntityLabel};
use crate::tokenize::tokenize;

/// 从 user_prompt 抽 seed 实体标签（与 index 规则一致）。
pub fn seed_entities_from_query(query: &str) -> Vec<EntityLabel> {
    entities_from_text(query)
}

/// 将 graph 命中的 semantic id 合并进候选（去重，保留原顺序 + 图扩展在后）。
pub fn merge_graph_semantic_ids(base: &[String], graph_ids: &[String]) -> Vec<String> {
    let mut out = base.to_vec();
    for id in graph_ids {
        if !out.contains(id) {
            out.push(id.clone());
        }
    }
    out
}

/// 辅助：query token 与实体 label 模糊匹配。
pub fn entity_matches_query(entity_label: &str, query: &str) -> bool {
    let q = tokenize(query);
    let el = entity_label.to_ascii_lowercase();
    q.iter()
        .any(|t| el.contains(t.as_str()) || t.len() >= 4 && el.contains(t))
}
