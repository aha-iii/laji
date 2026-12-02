//! 上下文闸（拉 / 清）的内置实现与装配。
//!
//! Port 定义在 [`laji_core::ports::context_gate`]，默认实现在此：
//!
//! | 闸 | 实现 | 职责 |
//! |---|---|---|
//! | 拉 | [`ClearedResultPullGate`] | 被清原文 → `builtin:read_cleared_result` |
//! | 清 | [`ToolResultClearGate`] | 超长 `tool_result` → 可恢复淘汰 |
//!
//! 装配入口是 [`build_default_registry`]，由 `RunExecutor::deps` 调用并把结果放进
//! [`crate::loop::deps::RunDeps::gates`]。它同时按 `[context.gates]` 逐条启停：
//! **某道闸出问题时可以一条配置关掉它，不必回滚整个版本**。
//!
//! 推闸（`PushGate`）框架仍在 `laji_core` 里，但当前**没有任何实现**：曾经那个
//! 「共享黑板」推闸已随黑板机制一起移除（它与子任务结论经由工具返回值回流的方式重复）。
//!
//! ## 为什么装配在 `deps()` 而不是 daemon
//!
//! 默认实现住在 runtime，构造只需要 `Arc`；放 daemon 侧会让
//! `laji-extensions` 反向依赖 runtime 而成环。装配点留在 runtime 内部，依赖方向始终单向：
//! `core ← context ← runtime`。

pub mod cleared_result_pull;
pub mod history_clear;

use std::sync::Arc;

use laji_core::{GateRegistry, GatesSection};

pub use cleared_result_pull::{
    ClearedResultPullGate, ClearedResultSource, SessionStoreSource, CLEARED_RESULT_PULL_GATE_ID,
    READ_CLEARED_RESULT_TOOL,
};
pub use history_clear::{ToolResultClearGate, TOOL_RESULT_CLEAR_GATE_ID};

/// 装配内置闸，并按 [`GatesSection`] 逐条启停。
///
/// - `cleared_results`：被清原文的取回通道。刻意收成窄接口
///   [`ClearedResultSource`]，而不是整个 `SessionStore`——装配方不必知道
///   存储后端长什么样，测试也不必 mock 一整个存储。
/// - `prune_chars`：单条 `tool_result` 的字符顶（来自 `[context]` 剪枝阈值）；`0` = 由调用方在
///   [`laji_core::ClearContext`] 里给。
/// - `cfg`：`[context.gates]`。
///
/// 关掉的闸仍然会被注册，但以 `set_enabled(id, false)` 停用——这样
/// [`GateRegistry::pull_tool_definitions`] 会一并过滤掉它的工具定义，
/// 模型**看不到**这个工具，也就不会出现「以为能用却被拒」的困惑。
pub fn build_default_registry(
    cleared_results: Arc<dyn ClearedResultSource>,
    prune_chars: usize,
    cfg: &GatesSection,
) -> GateRegistry {
    let mut registry = GateRegistry::new();
    registry.register_pull(Arc::new(ClearedResultPullGate::new(cleared_results)));
    registry.register_clear(Arc::new(ToolResultClearGate::new(prune_chars)));

    for (id, enabled) in [
        (CLEARED_RESULT_PULL_GATE_ID, cfg.pull_cleared_result),
        (TOOL_RESULT_CLEAR_GATE_ID, cfg.clear_tool_results),
    ] {
        if !enabled {
            registry.set_enabled(id, false);
        }
    }
    registry
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::{AgentResult, GatesSection};

    struct NullSource;

    impl ClearedResultSource for NullSource {
        fn get_cleared_result(&self, _run: &str, _call: &str) -> AgentResult<Option<String>> {
            Ok(None)
        }
    }

    fn registry(cfg: &GatesSection) -> GateRegistry {
        build_default_registry(Arc::new(NullSource), 2000, cfg)
    }

    #[test]
    fn default_config_registers_clear_plus_one_pull() {
        let reg = registry(&GatesSection::default());
        assert_eq!(reg.push_gates().count(), 0, "推闸已无实现");
        assert_eq!(reg.pull_gates().count(), 1, "只剩「拉回被清原文」一条");
        assert_eq!(reg.clear_gates().count(), 1);
        let names: Vec<String> = reg
            .pull_tool_definitions()
            .into_iter()
            .map(|d| d.name)
            .collect();
        assert_eq!(names, vec![READ_CLEARED_RESULT_TOOL.to_string()]);
    }

    #[test]
    fn config_can_disable_each_gate_independently() {
        let mut cfg = GatesSection::default();
        cfg.clear_tool_results = false;
        let reg = registry(&cfg);
        assert_eq!(reg.clear_gates().count(), 0);
        assert_eq!(reg.pull_gates().count(), 1, "关一道闸不影响其它闸");

        let mut cfg = GatesSection::default();
        cfg.pull_cleared_result = false;
        let reg = registry(&cfg);
        assert!(
            reg.pull_tool_definitions().is_empty(),
            "停用的闸必须连工具定义一起摘掉，否则模型会以为它能用"
        );
    }

    #[test]
    fn disabling_everything_leaves_a_valid_empty_registry() {
        let cfg = GatesSection {
            pull_cleared_result: false,
            clear_tool_results: false,
            ..GatesSection::default()
        };
        let reg = registry(&cfg);
        assert_eq!(reg.push_gates().count(), 0);
        assert_eq!(reg.pull_gates().count(), 0);
        assert_eq!(reg.clear_gates().count(), 0);
        assert!(!reg.has_clear_gates());
        assert!(reg.pull_tool_definitions().is_empty());
    }
}
