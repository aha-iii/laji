//! 全仓唯一的 Run 形态判定：模式（[`ModeId`]）与场景（[`SceneId`]）。
//!
//! **不变量**：任何"按模式分支"的逻辑都必须调用 [`resolve_run_shape`]，不得各自再去读
//! [`StaticPromptOptions`] 的其它字段。这是"模式只判定一次"的落点 —— 历史上
//! profile 路由、mode 段 `applies_*` 链、output guide 三处各自解读布尔，一旦口径漂移
//! 就会静默产出错误的提示词。

use laji_core::{ApprovalMode, StaticPromptOptions};

/// Run 的审批模式 —— 与 [`ApprovalMode`] **一一对应**，没有兜底变体。
///
/// 这里曾经有个 `Fallback`，用来接住"runtime 把 `ApprovalMode` 有损投影成 5 个布尔、
/// 全部落到 `false`"的情形。那个变体本身就是缺陷的产物：它既不知道自己真实是什么模式，
/// 又必须在 prompt 里自称一份权限矩阵，于是写出了与 `laji-policy` 实际执行**相反**的
/// 声明（缺陷 A#14）。现在 `ApprovalMode` 直接透传，有几种模式就有几种取值 ——
/// 伪模式没有存在空间，"忘了配"也不再可能静默发生。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ModeId {
    Ask,
    Auto,
    Readonly,
    Plan,
    Debug,
}

impl ModeId {
    /// 穷举用；新增 [`ApprovalMode`] 变体时此数组与两份映射会一起编译失败，
    /// 迫使实现者补齐全套（护栏见 `tests/mode_guardrails.rs`）。
    pub const ALL: [ModeId; 5] = [
        ModeId::Ask,
        ModeId::Auto,
        ModeId::Readonly,
        ModeId::Plan,
        ModeId::Debug,
    ];

    /// [`ApprovalMode`] → [`ModeId`]；全仓唯一一处正向映射。
    pub fn from_approval_mode(mode: ApprovalMode) -> Self {
        match mode {
            ApprovalMode::Ask => ModeId::Ask,
            ApprovalMode::Auto => ModeId::Auto,
            ApprovalMode::ReadOnly => ModeId::Readonly,
            ApprovalMode::Plan => ModeId::Plan,
            ApprovalMode::Debug => ModeId::Debug,
        }
    }

    /// [`ModeId`] → [`ApprovalMode`]；反向映射，用于断言两个枚举不漂移。
    pub fn to_approval_mode(self) -> ApprovalMode {
        match self {
            ModeId::Ask => ApprovalMode::Ask,
            ModeId::Auto => ApprovalMode::Auto,
            ModeId::Readonly => ApprovalMode::ReadOnly,
            ModeId::Plan => ApprovalMode::Plan,
            ModeId::Debug => ApprovalMode::Debug,
        }
    }

    /// 对应 `profiles/builtin.toml` `[routes]` 的 key。唯一一处 mode → route key 映射。
    pub fn route_key(self) -> &'static str {
        match self {
            ModeId::Ask => "ask",
            ModeId::Auto => "auto",
            ModeId::Readonly => "readonly",
            ModeId::Plan => "plan",
            ModeId::Debug => "debug",
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            ModeId::Ask => "ask",
            ModeId::Auto => "auto",
            ModeId::Readonly => "readonly",
            ModeId::Plan => "plan",
            ModeId::Debug => "debug",
        }
    }

    /// 该模式在 static profile 白名单里对应的 Mode 段 contributor id。
    ///
    /// 用于加载期校验（V9）：**凡允许 `mode` 槽的 profile 都必须白名单全部模式的
    /// contributor**。否则某个模式的 Run 走到该 profile 时，Mode 手册段会因为
    /// "白名单里没有我的那一段"而静默消失 —— 这正是阶段 profile 继承固定模式白名单
    /// 时踩过的坑。
    pub fn mode_contributor_id(self) -> &'static str {
        match self {
            ModeId::Ask => "builtin:mode_ask",
            ModeId::Auto => "builtin:mode_auto",
            ModeId::Readonly => "builtin:mode_readonly",
            ModeId::Plan => "builtin:mode_plan",
            ModeId::Debug => "builtin:mode_debug",
        }
    }
}

/// 与 [`ModeId`] 正交的会话场景，可在同一模式下叠加。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SceneId {
    /// Chat / 零工具面：显式关闭 Mode 手册段。
    Chat,
    Inline,
    Subagent,
    Scheduled,
}

impl SceneId {
    pub const ALL: [SceneId; 4] = [
        SceneId::Chat,
        SceneId::Inline,
        SceneId::Subagent,
        SceneId::Scheduled,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            SceneId::Chat => "chat",
            SceneId::Inline => "inline",
            SceneId::Subagent => "subagent",
            SceneId::Scheduled => "scheduled",
        }
    }
}

/// 一次 Run 的形态：唯一模式 + 0..n 个正交场景。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunShape {
    pub mode: ModeId,
    pub scenes: Vec<SceneId>,
}

impl RunShape {
    pub fn has(&self, scene: SceneId) -> bool {
        self.scenes.contains(&scene)
    }

    /// 该形态是否应有 Mode 手册段（Chat 面显式关闭）。
    pub fn has_mode_section(&self) -> bool {
        !self.has(SceneId::Chat)
    }
}

/// 全仓唯一的模式/场景判定。
///
/// 模式**直接取** [`StaticPromptOptions::approval_mode`] —— runtime 已在唯一一处
/// 完成降级决策（见 `laji-runtime` 的 `reduce_approval_mode`），此处不做任何布尔组合
/// 推断。场景则由各正交开关独立收集。
pub fn resolve_run_shape(opts: &StaticPromptOptions) -> RunShape {
    let mut scenes = Vec::new();
    if opts.chat_surface_active {
        scenes.push(SceneId::Chat);
    }
    if opts.inline_mode {
        scenes.push(SceneId::Inline);
    }
    if opts
        .subagent_kind
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
    {
        scenes.push(SceneId::Subagent);
    }
    if opts
        .schedule_job_id
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
    {
        scenes.push(SceneId::Scheduled);
    }

    RunShape {
        mode: ModeId::from_approval_mode(opts.approval_mode),
        scenes,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts(mode: ApprovalMode) -> StaticPromptOptions {
        StaticPromptOptions {
            approval_mode: mode,
            ..StaticPromptOptions::default()
        }
    }

    /// 模式判定必须是纯函数：**只看 `approval_mode`**，场景开关一律不影响它。
    #[test]
    fn mode_depends_only_on_approval_mode() {
        for mode in ModeId::ALL {
            for mask in 0u8..16 {
                let mut o = opts(mode.to_approval_mode());
                if mask & 1 != 0 {
                    o.inline_mode = true;
                }
                if mask & 2 != 0 {
                    o.subagent_kind = Some("explore".into());
                }
                if mask & 4 != 0 {
                    o.schedule_job_id = Some("job-1".into());
                }
                if mask & 8 != 0 {
                    o.chat_surface_active = true;
                }
                assert_eq!(
                    resolve_run_shape(&o).mode,
                    mode,
                    "scenes must never change the mode (mask {mask:#06b})"
                );
            }
        }
    }

    /// 两个枚举互为逆映射：任何一侧加了变体而另一侧没跟上，这里立刻红。
    #[test]
    fn mode_id_roundtrips_with_approval_mode() {
        for mode in ModeId::ALL {
            assert_eq!(
                ModeId::from_approval_mode(mode.to_approval_mode()),
                mode,
                "ModeId {mode:?} does not roundtrip through ApprovalMode"
            );
        }
    }

    #[test]
    fn scenes_collect_independently() {
        let mut o = opts(ApprovalMode::Auto);
        o.inline_mode = true;
        o.subagent_kind = Some("explore".into());
        o.schedule_job_id = Some("job-1".into());
        let shape = resolve_run_shape(&o);
        assert!(shape.has(SceneId::Inline));
        assert!(shape.has(SceneId::Subagent));
        assert!(shape.has(SceneId::Scheduled));
        assert!(!shape.has(SceneId::Chat));
        assert!(shape.has_mode_section());
    }

    /// Chat 面关掉 Mode 段，但**模式本身仍然可查**（不再被伪装成别的模式）。
    #[test]
    fn chat_suppresses_section_but_keeps_real_mode() {
        let mut o = opts(ApprovalMode::Plan);
        o.chat_surface_active = true;
        let shape = resolve_run_shape(&o);
        assert_eq!(shape.mode, ModeId::Plan);
        assert!(shape.has(SceneId::Chat));
        assert!(!shape.has_mode_section());
    }
}
