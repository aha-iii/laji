//! # laji-security
//!
//! Laji 的**安全域**：与权限链（`laji-policy`）分离的一层，回答「这个动作本身危险吗」，
//! 而不是「这个动作在当前档位下要不要审批」。
//!
//! ## 分层
//!
//! ```text
//! engine   SecurityEngine        闸门链 + 短路 + 审计旁路
//!   ↑
//! gates    Gate / GateRegistry   插件化判定单元（8 个内置闸门）
//!   ↑
//! rules    Rule / RuleSet        tool:/shell: 规则语法（全 workspace 唯一实现）
//! protection ProtectionRegistry  受保护路径（4 组内置 + 用户追加）
//! cmd      segments/write_targets/read_targets 命令文本词法分析
//! non_file_targets               不落地的空设备（$null / NUL / /dev/null）
//! hard_deny check()              出厂硬拒清单（唯一事实源）
//!   ↑
//! domain   SecurityRequest/Verdict/Finding/Enforcement
//! ```
//!
//! 依赖只能自下而上。闸门之间互不依赖、无共享可变状态——新增一类威胁 =
//! 新增一个 [`gates::Gate`] 实现并在 [`engine::SecurityEngine::from_policy`] 里注册。
//!
//! ## 与权限链的关系
//!
//! 治理链的判定顺序是：**安全闸门 → capability preset → 权限链**。
//! 安全闸门里的 `Deny` 不可被 `[permissions].allow` 解除；`Confirm` 则回落到
//! 既有的审批卡片通道，与审批档位正交（档位设成「自动放行」也不会静默吃掉它）。
//!
//! ## 配置
//!
//! 全部开关见 [`laji_core::SecuritySection`] / `config.toml` 的 `[security]` 段。

pub mod audit;
pub mod cmd;
pub mod config;
pub mod domain;
pub mod engine;
pub mod gates;
pub mod hard_deny;
pub mod ledger;
pub mod non_file_targets;
pub mod prompt_guard;
pub mod protection;
pub mod redact;
pub mod rules;

pub use config::{
    DeleteBudgetPolicy, EgressPolicy, ExtSource, FileScope, GateToggles, SecurityPolicy,
    SupplyChainPolicy, SystemOpsPolicy,
};
pub use domain::{Enforcement, Finding, RiskLevel, SecurityRequest, SecurityVerdict};
pub use engine::{build_engine, SecurityEngine};
pub use gates::{Gate, GateDeps, GateRegistry};
pub use ledger::{Counter, Ledger, MemoryLedger};
pub use protection::{ProtectedGroup, ProtectedHit, ProtectionRegistry};
pub use rules::{Glob, Rule, RuleKind, RuleSet};
