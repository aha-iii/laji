//! **Port**：上下文三闸 —— 持久状态进入模型上下文的**三条功能不同的通道**。
//!
//! 这不是「一种截断策略」，而是三道互不替代的闸：
//!
//! | 闸 | 放什么 | 关键约束 |
//! |---|---|---|
//! | [`PushGate`]（推） | 目标 / 计划 / 当前状态 | **只放指针与结论**，必须有硬上限 |
//! | [`PullGate`]（拉） | 证据 / 原文 / 历史详情 | 模型按需取回；**必须配触发器** |
//! | [`ClearGate`]（清） | —— | **丢内容、保调用记录**；零推理成本、可恢复 |
//!
//! ## 为什么必须是三道
//!
//! - **只有推** → 状态单调增长，最终撑爆预算（本仓库 2026-10-05 事故：一段状态涨到 18KB，
//!   注入时被字节切成半句话，切点落进汉字中间 panic，被看门狗误报成 `run_stalled`）。
//! - **只有拉** → 模型不会自觉去拉，失败是**静默的**（Claude Code 需要专门注入
//!   `Update your todos.` 提醒，Anthropic memory tool 需要预置默认协议）。
//! - **推 + 拉，无清** → 历史仍然单调累积，直到 context rot / 超窗口。
//!
//! ## 扩展方式
//!
//! 实现任一 trait 后 `register_*`，或由插件 manifest 贡献；启停由
//! [`GateRegistry::set_enabled`] 按 id 控制（配置驱动）。**这三条通道之外，
//! 不得再往上下文里直接塞持久状态**。
//!
//! ## 单位约定
//!
//! 本文件所有 `*_chars` 一律是 **Unicode 字符数**（`str::chars().count()`），
//! **不是字节数**。混用会让中文场景的实际预算缩水至 1/3（1 汉字 = 3 字节）。

use std::collections::BTreeSet;
use std::path::Path;
use std::sync::Arc;

use crate::domain::message::ChatMessage;
use crate::error::AgentResult;
use crate::ports::tool::ToolDefinition;

/// 闸门类别。三类闸的签名与语义完全不同，故不合并为单一 trait。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum GateKind {
    /// 推：把**有界视图**前置注入本轮上下文。
    Push,
    /// 拉：把状态**全文**暴露为工具，模型按需取回。
    Pull,
    /// 清：对历史做**可恢复**淘汰（丢内容、保调用记录与标识符）。
    Clear,
}

impl GateKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            GateKind::Push => "push",
            GateKind::Pull => "pull",
            GateKind::Clear => "clear",
        }
    }
}

// ---------------------------------------------------------------------------
// 推闸
// ---------------------------------------------------------------------------

/// 推闸的输入：**显式**传入所有可能被用到的状态，便于纯函数测试与幂等渲染。
#[derive(Debug)]
pub struct PushContext<'a> {
    pub run_id: &'a str,
    /// 子任务深度；0 = 根 Run。
    pub depth: u32,
    pub workspace_root: &'a str,
    pub user_prompt: &'a str,
}

/// 推闸的产物。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushOutput {
    /// 已按预算裁剪好的 markdown 段（**字符**口径）。
    pub section: String,
    /// 因预算被**整条**丢弃的条目数。>0 时 [`GateRegistry::render_push`] 会统一追加
    /// [`PUSH_OMIT_MARKER`] —— 模型必须知道「有东西被省略了」，而不是以为这就是全部。
    pub omitted_items: usize,
}

/// 推闸省略标记模板（`{n}` 替换为条目数）。
pub const PUSH_OMIT_MARKER: &str = "\n… (omitted {n} earlier item(s) for context budget)";

/// **Port**：把持久状态渲染成**有界视图**前置注入。
///
/// 实现约束：
/// - **只放指针与结论，不放全文**；全文走 [`PullGate`]。
/// - 超预算时**整条丢弃**并计入 `omitted_items`，**不得**输出半条内容。
/// - `budget_chars` 是字符上限，实现方负责按**字符边界**安全裁剪。
pub trait PushGate: Send + Sync {
    /// 稳定标识（配置启停 / 去重 / 事件上报都用它）。
    fn id(&self) -> &str;

    /// 数字小者先渲染。
    fn priority(&self) -> i32 {
        0
    }

    /// 渲染有界视图；`None` = 本轮不注入。
    fn render(&self, ctx: &PushContext<'_>, budget_chars: usize) -> Option<PushOutput>;
}

// ---------------------------------------------------------------------------
// 拉闸
// ---------------------------------------------------------------------------

/// 拉闸的输入：绑定到**具体 Run** 的上下文。
///
/// 拉闸是无状态单例（`Arc<dyn PullGate>` 跨 Run 共享），所以 Run 身份必须**显式传入**，
/// 不能存在闸里——否则并发 Run 会互相串状态。
#[derive(Debug, Clone, Copy)]
pub struct PullContext<'a> {
    pub run_id: &'a str,
    pub workspace: &'a Path,
}

/// **Port**：把持久状态暴露为**模型可调用的工具**。
///
/// 实现约束：
/// - 返回的 `ToolDefinition.name` 必须全局唯一（建议前缀 `builtin:`）。
/// - 只读拉取，`ToolKind::ReadOnly`；不得产生副作用。
/// - **必须**提供 [`PullGate::protocol_hint`] 或等价的触发器：纯拉式架构
///   在模型「没想到去拉」时会静默漏信息。
pub trait PullGate: Send + Sync {
    fn id(&self) -> &str;

    fn priority(&self) -> i32 {
        0
    }

    /// 暴露给模型的工具定义。
    fn tool_definitions(&self) -> Vec<ToolDefinition>;

    /// 执行一次拉取。`Ok(None)` = 该工具名不属于本闸（交给下一个）。
    fn invoke(
        &self,
        ctx: &PullContext<'_>,
        tool_name: &str,
        arguments_json: &str,
    ) -> AgentResult<Option<String>>;

    /// 注入到提示词末尾的「先查这里」默认协议；`None` = 不需要。
    fn protocol_hint(&self) -> Option<String> {
        None
    }
}

// ---------------------------------------------------------------------------
// 清闸
// ---------------------------------------------------------------------------

/// 清闸的输入。
#[derive(Debug, Clone, Copy)]
pub struct ClearContext<'a> {
    pub run_id: &'a str,
    /// 最近 N 轮受保护（热区），不得清理。
    pub keep_recent_turns: usize,
    /// 单条 tool result 的字符顶。
    pub max_result_chars: usize,
    /// 本轮可释放的字符目标；0 = 不设目标。
    pub budget_chars: usize,
}

/// 一条可恢复清理记录：**内容被移除，但调用记录与标识符保留**。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClearRecord {
    pub gate_id: String,
    /// 稳定标识（`tool_call_id` / 路径 / 引用 id），供模型按需取回。
    pub anchor: String,
    pub chars_before: usize,
    pub chars_after: usize,
    /// 被移除的**原文**，供持久化后按 `anchor` 恢复。
    ///
    /// **恒应有值**：不可恢复的淘汰违反「任何不可逆压缩都带风险」这条铁律，
    /// 上层据此把全文写入 `pruned_tool_blobs` 之类的恢复表。
    pub original: Option<String>,
}

impl ClearRecord {
    /// 全文是否已另存（可恢复）。
    pub fn recoverable(&self) -> bool {
        self.original.is_some()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClearOutcome {
    pub records: Vec<ClearRecord>,
}

impl ClearOutcome {
    /// 释放的字符数（按**字符**计）。
    pub fn saved_chars(&self) -> usize {
        self.records
            .iter()
            .map(|r| r.chars_before.saturating_sub(r.chars_after))
            .sum()
    }

    pub fn is_empty(&self) -> bool {
        self.records.is_empty()
    }

    pub fn merge(&mut self, other: ClearOutcome) {
        self.records.extend(other.records);
    }
}

/// **Port**：对历史消息做**可恢复**淘汰。
///
/// 实现约束（Anthropic context editing 的 `clear_tool_uses` 语义）：
/// - **丢内容、保调用记录**：`tool_use`（assistant 的 `tool_calls`）必须原样保留，
///   只替换 `tool_result`（`Role::Tool`）的正文为占位符。
/// - 被移除的正文必须**可恢复**（另存后按 anchor 取回），`recoverable = true`。
/// - 不得触碰 [`ClearContext::keep_recent_turns`] 指定的热区。
pub trait ClearGate: Send + Sync {
    fn id(&self) -> &str;

    fn priority(&self) -> i32 {
        0
    }

    fn apply(&self, messages: &mut [ChatMessage], ctx: &ClearContext<'_>) -> ClearOutcome;
}

// ---------------------------------------------------------------------------
// 注册表
// ---------------------------------------------------------------------------

/// 三闸注册表：唯一的装配点，支持内置默认实现与插件贡献混装。
///
/// 启停按 id 控制（`[context.gates] is_enabled("clear:tool-results") = false`），
/// 便于灰度与故障隔离——**闸门出问题时可以单独关掉，而不必回滚整个版本**。
#[derive(Default, Clone)]
pub struct GateRegistry {
    push: Vec<Arc<dyn PushGate>>,
    pull: Vec<Arc<dyn PullGate>>,
    clear: Vec<Arc<dyn ClearGate>>,
    disabled: BTreeSet<String>,
}

impl std::fmt::Debug for GateRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GateRegistry")
            .field(
                "push",
                &self.push.iter().map(|g| g.id()).collect::<Vec<_>>(),
            )
            .field(
                "pull",
                &self.pull.iter().map(|g| g.id()).collect::<Vec<_>>(),
            )
            .field(
                "clear",
                &self.clear.iter().map(|g| g.id()).collect::<Vec<_>>(),
            )
            .field("disabled", &self.disabled)
            .finish()
    }
}

impl GateRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_push(&mut self, gate: Arc<dyn PushGate>) {
        self.push.push(gate);
        self.push.sort_by_key(|g| g.priority());
    }

    pub fn register_pull(&mut self, gate: Arc<dyn PullGate>) {
        self.pull.push(gate);
        self.pull.sort_by_key(|g| g.priority());
    }

    pub fn register_clear(&mut self, gate: Arc<dyn ClearGate>) {
        self.clear.push(gate);
        self.clear.sort_by_key(|g| g.priority());
    }

    /// 按 id 启停（配置驱动）。未知 id 也记录，便于插件后加载。
    pub fn set_enabled(&mut self, id: &str, enabled: bool) {
        if enabled {
            self.disabled.remove(id);
        } else {
            self.disabled.insert(id.to_string());
        }
    }

    pub fn is_enabled(&self, id: &str) -> bool {
        !self.disabled.contains(id)
    }

    /// 已启用的推闸（按 priority 升序）。
    pub fn push_gates(&self) -> impl Iterator<Item = &Arc<dyn PushGate>> {
        self.push.iter().filter(|g| self.is_enabled(g.id()))
    }

    pub fn pull_gates(&self) -> impl Iterator<Item = &Arc<dyn PullGate>> {
        self.pull.iter().filter(|g| self.is_enabled(g.id()))
    }

    pub fn clear_gates(&self) -> impl Iterator<Item = &Arc<dyn ClearGate>> {
        self.clear.iter().filter(|g| self.is_enabled(g.id()))
    }

    pub fn len(&self) -> usize {
        self.push.len() + self.pull.len() + self.clear.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// 是否注册了任何**已启用**的清闸（决定压缩管道是否把 prune 交给注册表）。
    pub fn has_clear_gates(&self) -> bool {
        self.clear_gates().next().is_some()
    }

    /// 顺序渲染所有已启用推闸，逐闸从 `total_budget_chars` 里按先到先得扣减。
    ///
    /// **统一追加省略标记**：任何 `omitted_items > 0` 的产物都会被追加
    /// [`PUSH_OMIT_MARKER`]，实现方不可能「忘了告诉模型有东西被省略」。
    ///
    /// 返回 `(gate_id, 已就绪的段落)`；调用方直接 join 即可。
    pub fn render_push(
        &self,
        ctx: &PushContext<'_>,
        total_budget_chars: usize,
    ) -> Vec<(String, String)> {
        let mut remaining = total_budget_chars;
        let mut out = Vec::new();
        for gate in self.push_gates() {
            if remaining == 0 {
                break;
            }
            let Some(mut product) = gate.render(ctx, remaining) else {
                continue;
            };
            if product.section.is_empty() {
                continue;
            }
            if product.omitted_items > 0 {
                product
                    .section
                    .push_str(&PUSH_OMIT_MARKER.replace("{n}", &product.omitted_items.to_string()));
            }
            remaining = remaining.saturating_sub(product.section.chars().count());
            out.push((gate.id().to_string(), product.section));
        }
        out
    }

    /// 汇总所有已启用拉闸的工具定义。
    pub fn pull_tool_definitions(&self) -> Vec<ToolDefinition> {
        self.pull_gates()
            .flat_map(|g| g.tool_definitions())
            .collect()
    }

    /// 路由一次拉取；`None` = 没有闸认领该工具名。
    pub fn invoke_pull(
        &self,
        ctx: &PullContext<'_>,
        tool_name: &str,
        arguments_json: &str,
    ) -> AgentResult<Option<String>> {
        for gate in self.pull_gates() {
            if let Some(out) = gate.invoke(ctx, tool_name, arguments_json)? {
                return Ok(Some(out));
            }
        }
        Ok(None)
    }

    /// 汇总所有已启用拉闸的默认协议片段。
    pub fn pull_protocol_hints(&self) -> Vec<String> {
        self.pull_gates()
            .filter_map(|g| g.protocol_hint())
            .collect()
    }

    /// 依次施加所有已启用清闸。
    pub fn apply_clear(
        &self,
        messages: &mut [ChatMessage],
        ctx: &ClearContext<'_>,
    ) -> ClearOutcome {
        let mut total = ClearOutcome::default();
        for gate in self.clear_gates() {
            total.merge(gate.apply(messages, ctx));
        }
        total
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct NoopPush {
        id: String,
        prio: i32,
        omit: usize,
    }

    impl PushGate for NoopPush {
        fn id(&self) -> &str {
            &self.id
        }
        fn priority(&self) -> i32 {
            self.prio
        }
        fn render(&self, _ctx: &PushContext<'_>, budget: usize) -> Option<PushOutput> {
            if budget == 0 {
                return None;
            }
            Some(PushOutput {
                section: "x".repeat(10),
                omitted_items: self.omit,
            })
        }
    }

    fn ctx() -> PushContext<'static> {
        PushContext {
            run_id: "r",
            depth: 0,
            workspace_root: "/w",
            user_prompt: "hi",
        }
    }

    #[test]
    fn renders_in_priority_order_and_appends_omit_marker() {
        let mut reg = GateRegistry::new();
        reg.register_push(Arc::new(NoopPush {
            id: "b".into(),
            prio: 20,
            omit: 0,
        }));
        reg.register_push(Arc::new(NoopPush {
            id: "a".into(),
            prio: 10,
            omit: 3,
        }));
        let out = reg.render_push(&ctx(), 1000);
        assert_eq!(out[0].0, "a", "priority 小者在前");
        assert!(out[0].1.contains("omitted 3 earlier item"));
        assert_eq!(out[1].0, "b");
        assert!(!out[1].1.contains("omitted"), "无省略时不加标记");
    }

    #[test]
    fn respects_total_budget_and_stops() {
        let mut reg = GateRegistry::new();
        reg.register_push(Arc::new(NoopPush {
            id: "a".into(),
            prio: 0,
            omit: 0,
        }));
        reg.register_push(Arc::new(NoopPush {
            id: "b".into(),
            prio: 1,
            omit: 0,
        }));
        let out = reg.render_push(&ctx(), 10);
        assert_eq!(out.len(), 1, "预算耗尽后不再渲染后续闸");
    }

    #[test]
    fn disabled_gate_is_skipped() {
        let mut reg = GateRegistry::new();
        reg.register_push(Arc::new(NoopPush {
            id: "a".into(),
            prio: 0,
            omit: 0,
        }));
        reg.set_enabled("a", false);
        assert!(reg.render_push(&ctx(), 100).is_empty());
        reg.set_enabled("a", true);
        assert_eq!(reg.render_push(&ctx(), 100).len(), 1);
    }
}
