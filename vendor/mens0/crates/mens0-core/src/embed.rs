//! 稀疏 bag-of-token 向量（零外部模型）；与 lexical recall 做 hybrid 融合。

use crate::tokenize::tokenize;

/// 固定维哈希 bag 向量（L2 归一化）。
pub fn sparse_embed(text: &str, dims: usize) -> Vec<f32> {
    let dims = dims.max(64);
    let mut v = vec![0f32; dims];
    for t in tokenize(text) {
        let h = fnv1a(&t) % dims;
        v[h] += 1.0;
    }
    l2_normalize(&mut v);
    v
}

pub fn cosine(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }
    a.iter().zip(b.iter()).map(|(x, y)| x * y).sum()
}

fn l2_normalize(v: &mut [f32]) {
    let n: f32 = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if n > 1e-6 {
        for x in v.iter_mut() {
            *x /= n;
        }
    }
}

fn fnv1a(s: &str) -> usize {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h as usize
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn similar_text_higher_cosine() {
        let a = sparse_embed("cargo build in wsl linux", 128);
        let b = sparse_embed("run cargo build under wsl", 128);
        let c = sparse_embed("completely unrelated database migration", 128);
        assert!(cosine(&a, &b) > cosine(&a, &c));
    }
}
