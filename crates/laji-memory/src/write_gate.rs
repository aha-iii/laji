//! 写入门控：按来源与配置决定是否允许写入。

use laji_core::memory::NOTE_MAX_BYTES;
use laji_core::{MemorySource, MemoryWriteOutcome, MemoryWriteRequest};

use crate::secret::looks_like_secret;

/// 记忆写入门控配置（对应 `config.toml [memory]`，Phase B 完整接入）。
#[derive(Debug, Clone)]
pub struct WriteGateConfig {
    /// `Inferred` 是否允许（默认 false）。
    pub allow_inferred: bool,
    /// 自动 session digest 写入（旧旁路，默认关；见 `MemorySection::auto_digest`）。
    pub auto_digest: bool,
    /// 从用户原话提取 fact。
    pub extract_user_facts: bool,
    /// 注入时分 verified / tentative 阈值。
    pub verified_threshold: f32,
}

impl Default for WriteGateConfig {
    fn default() -> Self {
        // 与 `MemorySection::default()` 保持同一口径（`extract_user_facts = true`）。
        // 两套默认值曾不一致（此处 false / 配置 true），任何没从配置构造 policy 的路径
        // （测试、CLI 子命令、插件）都会默默把「自动抽取」关掉。
        Self {
            allow_inferred: false,
            auto_digest: false,
            extract_user_facts: true,
            verified_threshold: 0.9,
        }
    }
}

/// 评估写入请求；不访问 DB（去重/冲突由 store 完成）。
pub fn evaluate_write(req: &MemoryWriteRequest, cfg: &WriteGateConfig) -> Result<(), String> {
    let content = req.content.trim();
    if content.is_empty() {
        return Err("note must not be empty".into());
    }
    if content.contains('\n') || content.contains('\r') {
        return Err("note must be a single line".into());
    }
    if content.len() > NOTE_MAX_BYTES {
        return Err(format!(
            "note is {} bytes; limit is {NOTE_MAX_BYTES}",
            content.len()
        ));
    }
    if let Some(reason) = looks_like_secret(content) {
        return Err(format!("secret scan rejected: {reason}"));
    }
    match req.source {
        MemorySource::Inferred if !cfg.allow_inferred && !req.user_confirmed_inferred => {
            return Err(
                "inferred memory rejected; use confirm=true after user approval or raise confidence via tool result"
                    .into(),
            );
        }
        MemorySource::UserSaid if !cfg.extract_user_facts => {
            return Err("user_said extraction disabled in config".into());
        }
        MemorySource::SessionDigest if !cfg.auto_digest => {
            return Err("session digest auto-remember disabled".into());
        }
        _ => {}
    }
    Ok(())
}

/// 构造带默认置信度的 MemoryWriteOutcome 前置检查。
pub fn pre_write_check(
    req: &MemoryWriteRequest,
    cfg: &WriteGateConfig,
) -> Result<f32, MemoryWriteOutcome> {
    if let Err(reason) = evaluate_write(req, cfg) {
        return Err(MemoryWriteOutcome::Rejected { reason });
    }
    Ok(req
        .confidence
        .unwrap_or_else(|| req.source.default_confidence()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::MemoryWriteRequest;

    #[test]
    fn rejects_inferred_by_default() {
        let cfg = WriteGateConfig::default();
        let req = MemoryWriteRequest {
            workspace_id: "/ws".into(),
            content: "maybe uses redis".into(),
            source: MemorySource::Inferred,
            confidence: None,
            tool_name: None,
            tool_call_id: None,
            user_confirmed_inferred: false,
        };
        assert!(evaluate_write(&req, &cfg).is_err());
        let req = MemoryWriteRequest {
            user_confirmed_inferred: true,
            ..req
        };
        assert!(evaluate_write(&req, &cfg).is_ok());
    }

    #[test]
    fn default_gate_matches_memory_section_defaults() {
        // 回归：两套默认值曾不一致（false vs true），没从配置构造的路径会默默关掉抽取。
        let gate = WriteGateConfig::default();
        let section = laji_core::MemorySection::default();
        assert_eq!(gate.extract_user_facts, section.extract_user_facts);
        assert_eq!(gate.allow_inferred, section.allow_inferred);
        assert_eq!(gate.auto_digest, section.auto_digest);
        assert_eq!(gate.verified_threshold, section.verified_threshold);
    }
}
