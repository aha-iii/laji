//! 多 backend 检索结果的 RRF 融合（纯函数）。

use laji_core::RetrievalHit;

/// RRF 常数；与 `laji-index::search::RRF_K` 一致。
const RRF_K: f64 = 60.0;

fn hit_key(h: &RetrievalHit) -> (String, u32, String) {
    (h.path.clone(), h.start_line, format!("{:?}", h.source))
}

/// 输入若干 backend 的命中列表（各列表已按 score 降序），输出融合后降序结果。
pub fn fuse_hits(lists: &[Vec<RetrievalHit>], max_hits: usize) -> Vec<RetrievalHit> {
    use std::collections::HashMap;

    if max_hits == 0 {
        return Vec::new();
    }
    let mut acc: HashMap<(String, u32, String), (f64, RetrievalHit)> = HashMap::new();
    for list in lists {
        for (rank, hit) in list.iter().enumerate() {
            let key = hit_key(hit);
            let rrf = 1.0 / (RRF_K + rank as f64 + 1.0);
            acc.entry(key)
                .and_modify(|(score, existing)| {
                    *score += rrf;
                    if hit.score > existing.score {
                        *existing = hit.clone();
                    }
                })
                .or_insert((rrf, hit.clone()));
        }
    }
    let mut merged: Vec<(f64, RetrievalHit)> = acc
        .into_iter()
        .map(|(_, (score, mut hit))| {
            hit.score = score;
            (score, hit)
        })
        .collect();
    merged.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.1.path.cmp(&b.1.path))
    });
    merged.truncate(max_hits);
    merged.into_iter().map(|(_, h)| h).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::RetrievalSource;

    fn hit(path: &str, line: u32, score: f64, source: RetrievalSource) -> RetrievalHit {
        RetrievalHit {
            source,
            path: path.into(),
            start_line: line,
            end_line: line + 10,
            symbol: None,
            score,
            text: "body".into(),
        }
    }

    #[test]
    fn fuse_prefers_dual_ranked_docs() {
        let a = vec![hit("a.rs", 1, 9.0, RetrievalSource::Code)];
        let b = vec![
            hit("a.rs", 1, 0.8, RetrievalSource::Memory),
            hit("b.rs", 5, 0.7, RetrievalSource::Web),
        ];
        let out = fuse_hits(&[a, b], 5);
        assert_eq!(out[0].path, "a.rs");
        assert!(out.iter().any(|h| h.path == "b.rs"));
    }
}
