//! 默认 [`SandboxPort`]：把配置交给 [`SandboxRegistry`] 解析，不可用时显式降级。
//!
//! 本文件刻意不含任何平台分支——平台判断都在 adapter 里，新增一个平台不需要动这里。

use std::path::Path;
use std::sync::Arc;

use laji_core::{SandboxDecision, SandboxPort};

use crate::sandbox::SandboxRegistry;

pub struct DefaultSandboxPort {
    registry: SandboxRegistry,
}

impl Default for DefaultSandboxPort {
    fn default() -> Self {
        Self {
            registry: SandboxRegistry::with_builtins(),
        }
    }
}

impl DefaultSandboxPort {
    /// 当前注册的 adapter id（供设置页展示与审计归因）。
    pub fn adapter_ids(&self) -> Vec<&'static str> {
        self.registry.ids()
    }
}

impl SandboxPort for DefaultSandboxPort {
    fn decide(
        &self,
        configured: &str,
        workspace: &Path,
        docker_container: Option<&str>,
        extra_writable: &[std::path::PathBuf],
    ) -> SandboxDecision {
        self.registry
            .decide(configured, workspace, docker_container, extra_writable)
    }
}

pub fn default_sandbox_port() -> Arc<dyn SandboxPort> {
    Arc::new(DefaultSandboxPort::default())
}
