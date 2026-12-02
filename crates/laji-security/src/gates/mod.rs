//! 闸门（Gate）层：**插件化**的安全判定单元。
//!
//! 每个闸门只回答一个问题：「这个动作要不要拦？拦到什么程度？」。
//! 闸门之间互不依赖、无共享可变状态，因此可以任意增删——这正是插件化的意义：
//! 新增一类威胁 = 新增一个实现 [`Gate`] 的模块 + 在 [`GateRegistry`] 里注册。
//!
//! 闸门**不**决定「谁调用、如何呈现」；那是 [`crate::engine::SecurityEngine`] 与上层的事。

use crate::domain::{Finding, SecurityRequest};
use crate::ledger::Ledger;
use laji_core::ToolKind;
use std::sync::Arc;

pub mod delete_budget;
pub mod egress;
pub mod hard_deny;
pub mod protected_path;
pub mod self_protect;
pub mod shell_scope;
pub mod supply_chain;
pub mod system_ops;

/// 一个安全闸门。
pub trait Gate: Send + Sync {
    /// 稳定机器可读 id（小写蛇形），用于审计归因、配置启停与 UI 展示。
    fn id(&self) -> &'static str;

    /// 执行顺序：数值越小越先。硬拒类闸门必须最先跑，避免被其他闸门「先命中先返回」掩盖。
    fn priority(&self) -> u8;

    /// 返回 `Some(finding)` 表示本闸门有意见；`None` = 不干预。
    fn evaluate(&self, req: &SecurityRequest<'_>) -> Option<Finding>;
}

/// 有序闸门集合。
#[derive(Default)]
pub struct GateRegistry {
    gates: Vec<Box<dyn Gate>>,
}

impl GateRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// 注册一个闸门；重复 id 直接替换（便于热重载与测试覆盖）。
    pub fn register(&mut self, gate: Box<dyn Gate>) {
        let id = gate.id();
        self.gates.retain(|g| g.id() != id);
        self.gates.push(gate);
    }

    pub fn ids(&self) -> Vec<&'static str> {
        let mut v: Vec<&'static str> = self.gates.iter().map(|g| g.id()).collect();
        v.sort_unstable();
        v
    }

    /// 按优先级升序取出，供引擎缓存。
    pub fn into_sorted(mut self) -> Vec<Box<dyn Gate>> {
        self.gates.sort_by_key(|g| g.priority());
        self.gates
    }
}

/// 闸门共享的依赖。构造期注入，之后只读。
#[derive(Clone)]
pub struct GateDeps {
    pub ledger: Arc<dyn Ledger>,
    pub protection: Arc<crate::protection::ProtectionRegistry>,
    pub policy: Arc<crate::config::SecurityPolicy>,
}

impl GateDeps {
    pub fn new(
        ledger: Arc<dyn Ledger>,
        protection: Arc<crate::protection::ProtectionRegistry>,
        policy: Arc<crate::config::SecurityPolicy>,
    ) -> Self {
        Self {
            ledger,
            protection,
            policy,
        }
    }
}

/// 一次调用「碰到的路径」及其动作类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Touch {
    Write,
    Delete,
    Read,
}

/// 从一次调用中提取全部被触及的路径。
///
/// 三条来源：专用文件工具的路径参数、外部工具声明的路径别名，以及 shell 文本里的
/// 读 / 重定向 / `tee` / `rm` 目标。shell 那一支是「用 shell 绕过文件工具」的兜底——
/// `shell_guard` 只管「用 shell 代替读 / 搜」，不管写入目标。
pub fn touched_paths(req: &SecurityRequest<'_>) -> Vec<(String, Touch)> {
    let mut out: Vec<(String, Touch)> = Vec::new();
    match req.kind {
        ToolKind::Write => {
            for p in req.declared_paths() {
                out.push((p, Touch::Write));
            }
            // `apply_patch` 里带 `kind: "delete"` 的 op 视为删除。
            if let Some(ops) = req.args().and_then(|a| a.get("ops").cloned()) {
                if let Some(arr) = ops.as_array() {
                    for op in arr {
                        let is_delete = op
                            .get("kind")
                            .or_else(|| op.get("op"))
                            .and_then(|v| v.as_str())
                            .is_some_and(|k| k.eq_ignore_ascii_case("delete"));
                        if is_delete {
                            if let Some(p) = op.get("path").and_then(|v| v.as_str()) {
                                out.push((p.to_string(), Touch::Delete));
                            }
                        }
                    }
                }
            }
        }
        ToolKind::Execute => {
            if let Some(cmd) = req.command() {
                for p in crate::cmd::write_targets(&cmd) {
                    out.push((p, Touch::Write));
                }
                for p in crate::cmd::read_targets(&cmd) {
                    out.push((p, Touch::Read));
                }
                for p in crate::cmd::delete_targets(&cmd) {
                    out.push((p, Touch::Delete));
                }
            }
        }
        ToolKind::ReadOnly => {
            for p in req.declared_paths() {
                out.push((p, Touch::Read));
            }
        }
    }
    out.retain(|(p, _)| !p.trim().is_empty());
    out
}
