//! 向量 ANN（USearch HNSW）；向量已单位化时用 `MetricKind::Cos`。
//!
//! 规模小于 [`ANN_MIN_VECTORS`] 时仍走暴力余弦（见 [`super::search::top_k_cosine`]）。

use laji_core::{AgentError, AgentResult};
use usearch::{Index, IndexOptions, MetricKind, ScalarKind};

/// 低于此数量不建 HNSW（建索引开销大于收益）。
pub const ANN_MIN_VECTORS: usize = 64;

pub struct AnnIndex {
    index: Index,
    dim: usize,
}

impl AnnIndex {
    pub fn build(dim: usize, rows: &[(i64, Vec<f32>)]) -> AgentResult<Self> {
        if rows.is_empty() {
            return Err(AgentError::Store("ann: empty vectors".into()));
        }
        let mut options = IndexOptions::default();
        options.dimensions = dim;
        options.metric = MetricKind::Cos;
        options.quantization = ScalarKind::F32;
        let index = Index::new(&options).map_err(|e| AgentError::Store(format!("ann new: {e}")))?;
        index
            .reserve(rows.len())
            .map_err(|e| AgentError::Store(format!("ann reserve: {e}")))?;
        for (id, vec) in rows {
            if vec.len() != dim {
                continue;
            }
            index
                .add(*id as u64, vec.as_slice())
                .map_err(|e| AgentError::Store(format!("ann add: {e}")))?;
        }
        Ok(Self { index, dim })
    }

    pub fn search(&self, query: &[f32], k: usize) -> AgentResult<Vec<(i64, f64)>> {
        if query.len() != self.dim || k == 0 {
            return Ok(Vec::new());
        }
        let matches = self
            .index
            .search(query, k)
            .map_err(|e| AgentError::Store(format!("ann search: {e}")))?;
        let mut out = Vec::with_capacity(matches.keys.len());
        for (key, dist) in matches.keys.iter().zip(matches.distances.iter()) {
            // Cos 距离：相似度 ≈ 1 - dist（USearch cos distance 定义）
            let sim = (1.0f64 - f64::from(*dist)).max(0.0);
            out.push((*key as i64, sim));
        }
        out.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(a.0.cmp(&b.0))
        });
        Ok(out)
    }

    pub fn dim(&self) -> usize {
        self.dim
    }

    pub fn len(&self) -> usize {
        self.index.size()
    }

    pub fn serialize(&self) -> AgentResult<Vec<u8>> {
        let mut buf = Vec::new();
        let path = std::env::temp_dir().join(format!(
            "nerve-ann-{}-{}.usearch",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let path_str = path
            .to_str()
            .ok_or_else(|| AgentError::Store("ann serialize: non-utf8 temp path".into()))?;
        self.index
            .save(path_str)
            .map_err(|e| AgentError::Store(format!("ann serialize: {e}")))?;
        buf = std::fs::read(&path).map_err(|e| AgentError::Store(format!("ann read: {e}")))?;
        let _ = std::fs::remove_file(&path);
        Ok(buf)
    }

    pub fn deserialize(dim: usize, blob: &[u8]) -> AgentResult<Self> {
        let path = std::env::temp_dir().join(format!(
            "nerve-ann-load-{}-{}.usearch",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::write(&path, blob)
            .map_err(|e| AgentError::Store(format!("ann write tmp: {e}")))?;
        let mut options = IndexOptions::default();
        options.dimensions = dim;
        options.metric = MetricKind::Cos;
        options.quantization = ScalarKind::F32;
        let index = Index::new(&options).map_err(|e| AgentError::Store(format!("ann new: {e}")))?;
        let path_str = path
            .to_str()
            .ok_or_else(|| AgentError::Store("ann deserialize: non-utf8 temp path".into()))?;
        index
            .load(path_str)
            .map_err(|e| AgentError::Store(format!("ann load: {e}")))?;
        let _ = std::fs::remove_file(&path);
        Ok(Self { index, dim })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ann_finds_nearest_neighbor() {
        let rows = vec![
            (1, vec![1.0, 0.0, 0.0]),
            (2, vec![0.0, 1.0, 0.0]),
            (3, vec![0.9, 0.1, 0.0]),
        ];
        let ann = AnnIndex::build(3, &rows).unwrap();
        let top = ann.search(&[1.0, 0.0, 0.0], 2).unwrap();
        assert_eq!(top[0].0, 1);
        assert!(top.iter().any(|(id, _)| *id == 3));
    }
}
