//! P2：`contributions.memory_hooks` — 写入后审计 /  enrich（不可绕过 write_gate）。

use mens0_contract::{RetainSemanticRequest, WriteOutcome};

/// Hook 上下文；不含 secrets。
pub struct MemoryWriteHookContext<'a> {
    pub workspace_id: &'a str,
    pub request: &'a RetainSemanticRequest,
    pub outcome: &'a WriteOutcome,
}

pub enum HookOutcome {
    Ok,
    Veto { reason: String },
}

/// 插件实现的写后 Hook；v1 registry 预留。
pub trait MemoryWriteHook: Send + Sync {
    fn after_retain(&self, ctx: MemoryWriteHookContext<'_>) -> HookOutcome;
}
