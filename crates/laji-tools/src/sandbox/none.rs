//! 无隔离 adapter：策略 + 审批是唯一防线，且如实声明这一点。

use std::path::Path;

use laji_core::{SandboxCapability, SandboxDecision, SandboxMode};

use super::SandboxAdapter;

pub struct NoneAdapter;

impl SandboxAdapter for NoneAdapter {
    fn id(&self) -> &'static str {
        "none"
    }

    fn mode(&self) -> SandboxMode {
        SandboxMode::None
    }

    /// 恒可用：它是降级终点，必须永远能兜住。
    fn available(&self, _docker_container: Option<&str>) -> bool {
        true
    }

    fn capability(&self) -> SandboxCapability {
        SandboxCapability::policy_only()
    }

    fn decide(
        &self,
        _workspace: &Path,
        _docker_container: Option<&str>,
        extra_writable: &[std::path::PathBuf],
    ) -> SandboxDecision {
        SandboxDecision {
            extra_writable: extra_writable.to_vec(),
            capability: self.capability(),
            ..Default::default()
        }
    }
}
