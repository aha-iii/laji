//! 检索结果类型与融合算法（纯函数，无 IO）。

use std::collections::HashMap;

use crate::chunk::ChunkKind;

/// RRF 常数：抑制头部排名差异的影响；60 为原论文推荐值。
pub const RRF_K: f64 = 60.0;

#[derive(Debug, Clone)]
pub struct SearchHit {
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub kind: ChunkKind,
    pub symbol: Option<String>,
    /// BM25 分数，或混合检索时的 RRF 分数；只用于排序，不同 Run 间不可比。
    pub score: f64,
    pub text: String,
}

/// Reciprocal Rank Fusion：输入若干按相关度降序的候选列表（`(doc_id, score)`），
/// 输出融合后的 `(doc_id, rrf_score)` 降序。
pub fn rrf_fuse(lists: &[Vec<(i64, f64)>]) -> Vec<(i64, f64)> {
    let mut acc: HashMap<i64, f64> = HashMap::new();
    for list in lists {
        for (rank, (id, _)) in list.iter().enumerate() {
            *acc.entry(*id).or_insert(0.0) += 1.0 / (RRF_K + rank as f64 + 1.0);
        }
    }
    let mut out: Vec<(i64, f64)> = acc.into_iter().collect();
    out.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.0.cmp(&b.0))
    });
    out
}

/// 暴力余弦（向量已单位化）：返回 top `limit` 的 `(chunk_id, similarity)`。
pub fn top_k_cosine(query: &[f32], vectors: &[(i64, Vec<f32>)], limit: usize) -> Vec<(i64, f64)> {
    let mut scored: Vec<(i64, f64)> = vectors
        .iter()
        .filter(|(_, v)| v.len() == query.len())
        .map(|(id, v)| (*id, crate::embeddings::dot(query, v) as f64))
        .collect();
    scored.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.0.cmp(&b.0))
    });
    scored.truncate(limit);
    scored
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rrf_prefers_docs_ranked_well_in_both_lists() {
        let bm25 = vec![(1, 9.0), (2, 8.0), (3, 7.0)];
        let vec = vec![(3, 0.9), (1, 0.8), (4, 0.7)];
        let fused = rrf_fuse(&[bm25, vec]);
        assert_eq!(fused[0].0, 1, "doc 1 is #1 and #2");
        assert_eq!(fused[1].0, 3, "doc 3 is #3 and #1");
        assert!(fused.iter().any(|(id, _)| *id == 4));
    }

    #[test]
    fn cosine_top_k_skips_dimension_mismatch() {
        let q = vec![1.0, 0.0];
        let vs = vec![(1, vec![0.0, 1.0]), (2, vec![1.0, 0.0]), (3, vec![1.0])];
        let top = top_k_cosine(&q, &vs, 5);
        assert_eq!(top[0].0, 2);
        assert_eq!(top.len(), 2);
    }
}
