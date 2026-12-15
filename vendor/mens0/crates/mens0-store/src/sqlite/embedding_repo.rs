//! 条目向量缓存（`entry_embeddings`）。
//!
//! 只做存取与失效判断，不碰网络：算向量是 `EmbeddingBackend` 的事。

use std::sync::Mutex;

use mens0_contract::{CachedEmbedding, MemoryError, MemoryResult};
use rusqlite::{params, Connection};

use super::util::now_ms;

pub struct EmbeddingRepo<'a> {
    pub conn: &'a Mutex<Connection>,
}

impl EmbeddingRepo<'_> {
    /// 按 `(entry_id, 正文哈希)` 取缓存；哈希对不上即视为 miss。
    pub fn load(
        &self,
        model: &str,
        wanted: &[(String, String)],
    ) -> MemoryResult<Vec<CachedEmbedding>> {
        if wanted.is_empty() {
            return Ok(Vec::new());
        }
        let wanted = serde_json::to_string(wanted).map_err(|e| MemoryError(e.to_string()))?;
        let conn = self.conn.lock().map_err(|_| MemoryError("lock poison".into()))?;
        let mut stmt = conn.prepare(
            "SELECT e.entry_id, e.content_hash, e.vec
             FROM json_each(?1) AS wanted
             JOIN entry_embeddings e
               ON e.entry_id = json_extract(wanted.value, '$[0]')
              AND e.content_hash = json_extract(wanted.value, '$[1]')
             WHERE e.model = ?2",
        ).map_err(|e| MemoryError(e.to_string()))?;
        let rows = stmt.query_map(params![wanted, model], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Vec<u8>>(2)?))
        }).map_err(|e| MemoryError(e.to_string()))?;
        let mut found = Vec::new();
        for row in rows {
            let (id, hash, blob) = row.map_err(|e| MemoryError(e.to_string()))?;
            if let Some(vector) = decode_vec(&blob) {
                found.push(CachedEmbedding::new(id, hash, vector));
            }
        }
        Ok(found)
    }

    pub fn save(&self, model: &str, rows: &[CachedEmbedding]) -> MemoryResult<()> {
        if rows.is_empty() {
            return Ok(());
        }
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        let tx = conn.transaction().map_err(|e| MemoryError(e.to_string()))?;
        let at = now_ms();
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO entry_embeddings \
                     (entry_id, model, content_hash, dim, vec, updated_at_ms) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
                     ON CONFLICT(entry_id) DO UPDATE SET \
                     model = excluded.model, content_hash = excluded.content_hash, \
                     dim = excluded.dim, vec = excluded.vec, updated_at_ms = excluded.updated_at_ms",
                )
                .map_err(|e| MemoryError(e.to_string()))?;
            for row in rows {
                stmt.execute(params![
                    row.entry_id,
                    model,
                    row.content_hash,
                    row.vec.len() as i64,
                    encode_vec(&row.vec),
                    at
                ])
                .map_err(|e| MemoryError(e.to_string()))?;
            }
        }
        tx.commit().map_err(|e| MemoryError(e.to_string()))?;
        Ok(())
    }
}

fn encode_vec(v: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(v.len() * 4);
    for x in v {
        out.extend_from_slice(&x.to_le_bytes());
    }
    out
}

fn decode_vec(b: &[u8]) -> Option<Vec<f32>> {
    if b.is_empty() || b.len() % 4 != 0 {
        return None;
    }
    Some(
        b.chunks_exact(4)
            .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vec_roundtrip_preserves_bits() {
        let src = vec![0.0, -1.5, 3.25e-7, 1.0e30];
        assert_eq!(decode_vec(&encode_vec(&src)), Some(src));
    }

    #[test]
    fn truncated_blob_is_rejected() {
        let mut bytes = encode_vec(&[1.0, 2.0]);
        bytes.truncate(5);
        assert!(decode_vec(&bytes).is_none());
    }
}
