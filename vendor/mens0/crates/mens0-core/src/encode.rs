use mens0_contract::{MemorySource, RetainSemanticRequest, WriteOutcome};

#[derive(Debug, Clone)]
/// 写入门控策略；来源 `config.toml [memory]`，经 `MemorySection::encode_policy()` 映射。
pub struct EncodePolicy {
    pub allow_inferred: bool,
    pub verified_threshold: f32,
    pub note_max_bytes: usize,
}

impl Default for EncodePolicy {
    fn default() -> Self {
        Self {
            allow_inferred: false,
            verified_threshold: 0.9,
            note_max_bytes: 1024,
        }
    }
}

pub fn evaluate_retain(
    req: &RetainSemanticRequest,
    policy: &EncodePolicy,
) -> Result<f32, WriteOutcome> {
    let content = req.content.trim();
    if content.is_empty() {
        return Err(WriteOutcome::Rejected {
            reason: "content empty".into(),
        });
    }
    if content.contains('\n') {
        return Err(WriteOutcome::Rejected {
            reason: "content must be single line".into(),
        });
    }
    if content.len() > policy.note_max_bytes {
        return Err(WriteOutcome::Rejected {
            reason: format!("content exceeds {} bytes", policy.note_max_bytes),
        });
    }
    if matches!(req.source, MemorySource::Inferred)
        && !policy.allow_inferred
        && !req.user_confirmed_inferred
    {
        return Err(WriteOutcome::Rejected {
            reason: "inferred retain requires user_confirmed_inferred".into(),
        });
    }
    Ok(req
        .confidence
        .unwrap_or_else(|| req.source.default_confidence()))
}
