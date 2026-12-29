//! 多跳图扩展：从 query 命中实体 → 邻接实体 → 关联 semantic id。

use crate::graph_index::{entities_from_text, EntityLabel};
use crate::recall_terms::{path_key, path_matches};
use mens0_contract::EntityKind;
use std::collections::HashSet;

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

/// Extract topic and path seeds once per lookup, outside the SQLite row loop.
#[derive(Default)]
pub struct EntityQuery {
    topics: HashSet<String>,
    paths: HashSet<String>,
}

impl EntityQuery {
    pub fn new(query: &str) -> Self {
        let mut out = Self::default();
        for seed in seed_entities_from_query(query) {
            match seed.kind {
                EntityKind::Path => {
                    out.paths.insert(path_key(&seed.label));
                }
                _ => {
                    out.topics.insert(seed.label);
                }
            }
        }
        out
    }

    pub fn is_empty(&self) -> bool {
        self.topics.is_empty() && self.paths.is_empty()
    }

    pub fn matches(&self, label: &str) -> bool {
        self.topics.contains(label)
            || (!self.paths.is_empty() && path_matches(&self.paths, &path_key(label)))
    }
}

pub fn entity_matches_query(entity_label: &str, query: &str) -> bool {
    EntityQuery::new(query).matches(entity_label)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seeds_do_not_expand_substrings_or_identifier_fragments() {
        for (label, query) in [
            ("pnpm", "npm"),
            ("npm", "pnpm"),
            ("rust", "trustpilot"),
            ("docker", "dockerized"),
            ("postgres", "post"),
            ("cargo", "cargo_cache"),
            ("src/runtime.rs", "检查 src/model.rs:42"),
            ("src/runtime.rs", "rs"),
            ("src/runtime.rs", "test/runtime.rs"),
        ] {
            assert!(
                !entity_matches_query(label, query),
                "{label} matched {query}"
            );
        }
        for (label, query) in [
            ("npm", "用 npm 安装"),
            ("rust", "Rust语言"),
            ("grpc", "gRPC"),
            ("src/runtime.rs", r"检查 .\src\runtime.rs:4-9"),
            ("src/runtime.rs", "runtime.rs"),
        ] {
            assert!(entity_matches_query(label, query), "{label} missed {query}");
        }
    }
}
