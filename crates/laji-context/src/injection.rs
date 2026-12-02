//! 上下文注入策略：lazy（少给 / 懒给）与 full（eager）判定。

use laji_core::ContextInjectionMode;

use crate::{ContextHints, ContextRef};

/// lazy 模式下是否自动绑定 repo map（L1）。
pub fn should_bind_repo_map(mode: ContextInjectionMode, hints: &ContextHints) -> bool {
    match mode {
        ContextInjectionMode::Full => true,
        ContextInjectionMode::Lazy => has_explicit_index_triggers(hints),
    }
}

/// lazy 模式下是否预检索 snippets（L3）。
pub fn should_bind_snippets(mode: ContextInjectionMode, hints: &ContextHints) -> bool {
    match mode {
        ContextInjectionMode::Full => true,
        ContextInjectionMode::Lazy => {
            hints.has_code_range_refs() || hints.explicit_paths.iter().any(|p| !p.trim().is_empty())
        }
    }
}

/// 是否注入跨 session 摘要。
///
/// **两种模式都注入**：情景/跨会话线索是记忆里唯一能回答「上次在这个仓库干到哪」的东西，
/// 只给 full 模式等于默认开启的 lazy 永远看不到（`docs/design/memory-architecture-review.md` §4 L3）。
/// 代价由预算管，不由模式管：`[context].session_memory_tokens` = 0 即关闭，
/// 且整段受该预算截断（`laji-context::session_memory`）。
pub fn should_bind_session_memory(_mode: ContextInjectionMode) -> bool {
    true
}

/// lazy 模式下是否跳过 query_refine 的 LLM 调用。
pub fn skip_query_refine_llm(mode: ContextInjectionMode) -> bool {
    matches!(mode, ContextInjectionMode::Lazy)
}

pub fn include_tool_name_list(mode: ContextInjectionMode) -> bool {
    matches!(mode, ContextInjectionMode::Full)
}

fn has_explicit_index_triggers(hints: &ContextHints) -> bool {
    !hints.folder_paths().is_empty()
        || hints.has_code_range_refs()
        || hints.has_symbol_refs()
        || hints.explicit_paths.iter().any(|p| !p.trim().is_empty())
}

impl ContextHints {
    pub fn rule_seed_paths(&self) -> Vec<String> {
        let mut out: Vec<String> = self
            .open_files
            .iter()
            .chain(self.explicit_paths.iter())
            .filter(|p| !p.trim().is_empty())
            .cloned()
            .collect();
        for r in &self.context_refs {
            match r {
                ContextRef::Folder { path } | ContextRef::CodeRange { path, .. } => {
                    if !path.trim().is_empty() {
                        out.push(path.clone());
                    }
                }
                ContextRef::Symbol { name } | ContextRef::Skill { name } => {
                    if !name.trim().is_empty() {
                        out.push(name.clone());
                    }
                }
            }
        }
        out.sort();
        out.dedup();
        out
    }

    pub(crate) fn has_code_range_refs(&self) -> bool {
        self.context_refs
            .iter()
            .any(|r| matches!(r, ContextRef::CodeRange { .. }))
    }

    pub(crate) fn has_symbol_refs(&self) -> bool {
        self.context_refs
            .iter()
            .any(|r| matches!(r, ContextRef::Symbol { .. }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 跨会话/情景线索不能只在 full 模式注入：默认是 lazy，那样等于默认永远看不到
    /// （`docs/design/memory-architecture-review.md` §4 L3）。预算才是开关。
    #[test]
    fn session_memory_binds_in_both_modes() {
        assert!(should_bind_session_memory(ContextInjectionMode::Lazy));
        assert!(should_bind_session_memory(ContextInjectionMode::Full));
    }
}
