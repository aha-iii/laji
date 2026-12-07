//! Run 工具面（Tool Surface）：与 [`crate::ports::policy::ApprovalMode`] 正交，决定模型可见的工具 schema。

use serde::{Deserialize, Serialize};

/// Companion 面工具白名单 —— **唯一来源**：词面（`laji_system_prompt::companion`）按它渲染
/// 「你能做什么」，工具面（`laji_runtime::run_capabilities`）按它求交。
///
/// 两处读同一张表，才不会出现本项目历史上反复出现过的那类缺陷：
/// 提示词说有、工具表里没有（模型空喊），或反过来（有工具没指引，模型不知道自己能用）。
///
/// 刻意**不含**：`run_terminal`（在聊天气泡里跑批处理，噪音远大于收益）、
/// 浏览器族（依赖 IDE 桥，桌面端没有）、`app_*` 桌面自省（Debug 专用）、
/// 子代理族（这一面本身就是入口，再开一层只增加等待）。
pub const COMPANION_TOOL_NAMES: &[&str] = &[
    "builtin:read_file",
    "builtin:write_file",
    "builtin:apply_patch",
    "builtin:glob",
    "builtin:grep",
    "builtin:list_dir",
    "builtin:web_search",
    "builtin:web_fetch",
    "builtin:generate_image",
    "builtin:generate_video",
    "builtin:remember",
    // 桌宠自己的桌面手。它是 `#[cfg(target_os = "macos")]` 才注册的，非 mac 求交后
    // 自然为空，词面里的那一段也会因为工具不在而整段不渲染 —— 白名单只管「允许」。
    "builtin:computer_use",
];

/// 与 protobuf `ToolSurface` 数值对齐。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[repr(i32)]
pub enum ToolSurface {
    /// 未指定；解析为 [`Self::Code`]。
    #[default]
    Unspecified = 0,
    /// 代码 Agent：builtin + MCP（按 ApprovalMode 筛选）。
    Code = 1,
    /// 纯对话：默认 0 builtin；薄 system / 可选省略 workspace 块。
    Chat = 2,
    /// 创作面（**已废弃，P2 空占位**）：v1 里与 Chat 完全一致的工具集，
    /// 客户端 `UI_TOOL_SURFACES` 从来没有这个选项，所以从未被发送过。
    ///
    /// 保留数值 3 不删：老版本客户端可能已经发过 3，删掉会变成未知值。
    /// 创作类需求由 [`Self::Companion`] 承接（它同时覆盖检索、整理、闲聊）。
    Creative = 3,
    /// 用户显式委托给意图路由：与 `Unspecified` 语义相同，但表示「客户端确实表了态」。
    Auto = 4,
    /// 伙伴面：独立词面（`laji-system-prompt::companion`）+ 独立工具白名单
    /// （[`COMPANION_TOOL_NAMES`]）。
    ///
    /// 它是**能力维度**上的一格，与 `Code` / `Chat` 平级 —— 不是 Chat 的变体
    /// （一刀切成零工具面就废了），也不是 Code 的别名（不该看到仓库级工具全集与工程手册）。
    ///
    /// 桌宠（大肥鱼、`userData/Pet` 目录）是这一面的**当前唯一调用方**，不是它的定义：
    /// 气泡助手、移动端随手问都该复用这一面，而不是各开一个新枚举。
    Companion = 5,
}

impl ToolSurface {
    pub fn from_i32(v: i32) -> Option<Self> {
        match v {
            0 => Some(Self::Unspecified),
            1 => Some(Self::Code),
            2 => Some(Self::Chat),
            3 => Some(Self::Creative),
            4 => Some(Self::Auto),
            5 => Some(Self::Companion),
            _ => None,
        }
    }

    /// 持久化与 API 默认值：未指定 / Auto 等同 Code。
    ///
    /// `Companion` 解析为自身：词面与工具白名单是靠这个面选择的，退回 Code 就等于
    /// 悄悄换成工程助手（历史 `Unspecified → Code` 的兼容逻辑不能顺手把它吃掉）。
    pub fn resolve(self) -> Self {
        match self {
            Self::Unspecified | Self::Auto => Self::Code,
            other => other,
        }
    }

    pub fn is_companion(self) -> bool {
        matches!(self.resolve(), Self::Companion)
    }

    /// true：客户端显式要求「交给路由」——不是 Code 的锁定请求，也不是零工具面。
    /// `Unspecified`（未表态）不算，它要兼容老客户端把 0 当默认 Code 的行为。
    pub fn is_explicit_auto(self) -> bool {
        matches!(self, Self::Auto)
    }

    pub fn is_zero_tool_surface(self) -> bool {
        matches!(self.resolve(), Self::Chat | Self::Creative)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unspecified | Self::Auto | Self::Code => "code",
            Self::Chat => "chat",
            Self::Creative => "creative",
            Self::Companion => "companion",
        }
    }

    /// `config.toml` `[context].default_tool_surface` 与 CLI 旗标解析。
    ///
    /// `"pet"` 是遗留别名：早期版本把 `companion` 写成 `pet` 落进 config.toml，
    /// 删掉它会让这些配置静默退回 Code（= 换掉词面与工具白名单），所以只保留读、不再写。
    pub fn parse_config(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "chat" => Self::Chat,
            "creative" => Self::Creative,
            "companion" | "pet" => Self::Companion,
            "auto" => Self::Auto,
            "code" | "" => Self::Code,
            _ => Self::Code,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unspecified_resolves_to_code() {
        assert_eq!(ToolSurface::Unspecified.resolve(), ToolSurface::Code);
        assert!(!ToolSurface::Code.is_zero_tool_surface());
        assert!(ToolSurface::Chat.is_zero_tool_surface());
    }

    #[test]
    fn auto_resolves_to_code_but_stays_distinguishable() {
        assert_eq!(ToolSurface::Auto.resolve(), ToolSurface::Code);
        assert!(!ToolSurface::Auto.is_zero_tool_surface());
        assert!(ToolSurface::Auto.is_explicit_auto());
        assert!(!ToolSurface::Unspecified.is_explicit_auto());
        assert_eq!(ToolSurface::from_i32(4), Some(ToolSurface::Auto));
        assert_eq!(ToolSurface::parse_config("auto"), ToolSurface::Auto);
    }

    /// 伙伴面是**自己的**一个能力面：不许被 `resolve()` 折回 Code（那会换掉它的词面与白名单），
    /// 也不许被当成 Chat（零工具面 = 干不了活）。
    #[test]
    fn companion_surface_is_neither_code_nor_chat() {
        assert_eq!(ToolSurface::Companion.resolve(), ToolSurface::Companion);
        assert!(ToolSurface::Companion.is_companion());
        assert!(!ToolSurface::Companion.is_zero_tool_surface());
        assert!(!ToolSurface::Companion.is_explicit_auto());
        assert_eq!(ToolSurface::from_i32(5), Some(ToolSurface::Companion));
        assert_eq!(
            ToolSurface::parse_config(" COMPANION "),
            ToolSurface::Companion
        );
        assert_eq!(ToolSurface::Companion.as_str(), "companion");
    }

    /// 老版本把 `companion` 落盘成 `"pet"`，这条兼容不能断：断了那些配置会静默退回 Code。
    #[test]
    fn legacy_pet_string_still_parses_but_is_never_written() {
        assert_eq!(ToolSurface::parse_config("pet"), ToolSurface::Companion);
        assert_ne!(ToolSurface::Companion.as_str(), "pet");
    }
}
