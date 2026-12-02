//! 行为提示（hint）的唯一裁决点。
//!
//! ## 为什么需要这一层
//!
//! 「让模型用 todo」在两处落地：`builtin:update_todos` 必须在**工具表**里，`# Task list`
//! 必须在**提示词**里。两处若各自读配置、各自判断，就会漂移 —— 历史缺陷「创建了 todo
//! 但没卡片」「工具在表里却收不到指引」都是同源问题（见 `tests/todos_section.rs` 头注释）。
//!
//! 这里把「某一行为提示是否生效」收敛为**一次求值**，产物 [`HintDecisions`] 被两处消费：
//!
//! - `run_capabilities::resolve_run_tools` → 决定工具进不进表；
//! - `laji_system_prompt::contributors` → 决定提示词段渲不渲染。
//!
//! 同一份裁决派生，错配在结构上不可能发生，而不是靠测试兜。
//!
//! ## 分档语义
//!
//! | mode   | 工具 | 提示词 | 文案 |
//! |--------|------|--------|------|
//! | off    | 移除 | 不渲染 | — |
//! | auto   | 保留 | 渲染   | 简化档：`min_steps` 门槛、允许收尾与结论同轮 |
//! | always | 保留 | 渲染   | 完整档：每步必经 `in_progress`、关清单单独一轮 |
//!
//! `auto` 是默认值：两句小改（改文件 + 跑构建）不再弹清单，但长多步任务仍保留进度可见性。

use crate::config::{HintMode, HintsSection};

/// 一次 Run 的行为提示裁决结果。构造后只读，可自由克隆。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HintDecisions {
    pub todos: TodosHintDecision,
    /// 本 Run 是否允许 `builtin:update_todos` 进工具表。
    pub todos_tool_allowed: bool,
    /// 专家 / preset 的 `tools_allow` 是否显式点名了 `builtin:update_todos`。
    ///
    /// 点名即可覆盖配置里的 `off` —— 专家包若在自己的 SKILL 里约定用 todo 汇报进度，
    /// 全局关掉会**静默**废掉它，这种沉默的失效比多花几百 token 更糟。
    pub todos_pinned_by_allowlist: bool,
}

/// todo 行为提示的裁决结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TodosHintDecision {
    /// 生效档位（`off` 已经过 allowlist 覆盖，此处不会再是 `Off` 除非同时工具也不可用）。
    pub mode: HintMode,
    /// `mode == Auto` 时的步数门槛。
    pub min_steps: u8,
    /// 是否渲染提示词段。
    pub prompt_enabled: bool,
}

impl HintDecisions {
    /// 全部关闭。用于 Chat 面等不需要行为提示的场景。
    pub fn none() -> Self {
        Self {
            todos: TodosHintDecision {
                mode: HintMode::Off,
                min_steps: 0,
                prompt_enabled: false,
            },
            todos_tool_allowed: false,
            todos_pinned_by_allowlist: false,
        }
    }

    /// 按配置裁决。`pinned` 表示 allowlist 显式点名（见 [`Self::todos_pinned_by_allowlist`]）。
    pub fn resolve(cfg: &HintsSection, pinned: bool) -> Self {
        let declared = cfg.todos.mode;
        // allowlist 点名 = 调用方明确要这个能力，优先级高于全局配置。
        let effective = if pinned && !declared.is_enabled() {
            HintMode::Always
        } else {
            declared
        };
        let enabled = effective.is_enabled();
        Self {
            todos: TodosHintDecision {
                mode: effective,
                min_steps: cfg.todos.min_steps,
                prompt_enabled: enabled,
            },
            todos_tool_allowed: enabled,
            todos_pinned_by_allowlist: pinned && !declared.is_enabled(),
        }
    }

    /// 是否使用完整档文案（`always`）。
    pub fn todos_full_prompt(&self) -> bool {
        matches!(self.todos.mode, HintMode::Always) && self.todos.prompt_enabled
    }
}

impl Default for HintDecisions {
    fn default() -> Self {
        Self::resolve(&HintsSection::default(), false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::TodosHintSection;

    fn cfg(mode: HintMode, min_steps: u8) -> HintsSection {
        HintsSection {
            todos: TodosHintSection { mode, min_steps },
        }
    }

    #[test]
    fn default_is_auto_three_steps_and_enabled() {
        let d = HintDecisions::default();
        assert_eq!(d.todos.mode, HintMode::Auto);
        assert_eq!(d.todos.min_steps, 3);
        assert!(d.todos_tool_allowed);
        assert!(d.todos.prompt_enabled);
        assert!(!d.todos_full_prompt());
    }

    #[test]
    fn off_removes_tool_and_prompt_together() {
        let d = HintDecisions::resolve(&cfg(HintMode::Off, 3), false);
        assert!(!d.todos_tool_allowed, "off must drop the tool");
        assert!(!d.todos.prompt_enabled, "off must drop the prompt section");
    }

    #[test]
    fn always_keeps_full_prompt() {
        let d = HintDecisions::resolve(&cfg(HintMode::Always, 3), false);
        assert!(d.todos_tool_allowed);
        assert!(d.todos_full_prompt());
    }

    #[test]
    fn allowlist_pin_overrides_off() {
        let d = HintDecisions::resolve(&cfg(HintMode::Off, 3), true);
        assert!(
            d.todos_tool_allowed,
            "an expert that names the tool must keep it"
        );
        assert!(d.todos.prompt_enabled);
        assert!(d.todos_pinned_by_allowlist);
        assert_eq!(d.todos.mode, HintMode::Always);
    }

    #[test]
    fn allowlist_pin_does_not_downgrade_existing_mode() {
        let d = HintDecisions::resolve(&cfg(HintMode::Auto, 5), true);
        assert_eq!(d.todos.mode, HintMode::Auto);
        assert!(!d.todos_pinned_by_allowlist, "nothing was overridden");
    }

    #[test]
    fn mode_parsing_is_lossy_not_fatal() {
        assert_eq!(HintMode::parse_lossy("OFF"), HintMode::Off);
        assert_eq!(HintMode::parse_lossy(" always "), HintMode::Always);
        assert_eq!(HintMode::parse_lossy("typo"), HintMode::Auto);
        assert_eq!(HintMode::parse_lossy(""), HintMode::Auto);
    }

    /// 设置页三档下拉写进 `config.toml` 的字面量必须原样被这里认出来。
    ///
    /// TS 侧 `TodosHintMode = "off" | "auto" | "always"` 与这里的三个变体是同一份契约的
    /// 两端；任何一边改名而另一边没跟，用户点「关闭」会静默落回 `auto`。这条断言把
    /// 那个静默失败变成编译期之后的第一道红灯。
    #[test]
    fn settings_ui_strings_round_trip() {
        for (literal, want) in [
            ("off", HintMode::Off),
            ("auto", HintMode::Auto),
            ("always", HintMode::Always),
        ] {
            assert_eq!(
                HintMode::parse_lossy(literal),
                want,
                "UI literal {literal:?}"
            );
        }
    }
}
