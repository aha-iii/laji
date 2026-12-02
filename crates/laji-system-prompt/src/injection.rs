//! 与 static prompt 相关的注入策略（与 `laji-context::injection` 中 dynamic 部分分离）。

use laji_core::ContextInjectionMode;

pub fn include_tool_name_list(mode: ContextInjectionMode) -> bool {
    matches!(mode, ContextInjectionMode::Full)
}
