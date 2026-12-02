//! 分层预算：L0 规则 / L1 repo map / L2 显式附件与打开文件 / L3 检索片段 / L4 历史摘要。
//!
//! 每层有自己的上限，同时所有层共享 `total_chars`；按 L0 → L3 顺序分配，靠前的层
//! 优先级更高（规则永远比检索片段重要）。L4 的预算用于对话压缩时的摘要输出，
//! 不参与首轮 system prompt 分配。
//!
//! 单位：字符。配置以 token 表示，按 [`CHARS_PER_TOKEN`] 折算；精确计数在模型侧。

use laji_core::ContextSection;

/// 粗算：4 字符 ≈ 1 token（英文代码偏保守；中文更接近 1.5–2 字符/token，即实际偏松）。
pub const CHARS_PER_TOKEN: usize = 4;

/// 上下文注入预算（字符）。由 `config.toml [context]` 经 [`ContextBudget::from_section`] 折算。
#[derive(Debug, Clone, Copy)]
pub struct ContextBudget {
    /// 首轮 system 段总上限；0 = 不设总上限。
    pub total_chars: usize,
    /// L0：规则文本合计。
    pub rules_chars: usize,
    /// L0：项目 + 全局记忆合计；0 = 不注入。
    pub memory_chars: usize,
    /// L0：同 workspace session 摘要合计；0 = 不注入。
    pub session_memory_chars: usize,
    /// L1：repo map；0 = 关闭。
    pub repo_map_chars: usize,
    /// L2：单个显式附件上限。
    pub attachment_file_chars: usize,
    /// L2：全部显式附件合计。
    pub attachments_total_chars: usize,
    /// L2：打开文件骨架合计；0 = 只列路径。
    pub open_files_chars: usize,
    /// L2：编辑器选区合计；0 = 只列位置。
    pub selections_chars: usize,
    /// L2：diagnostics 合计；0 = 不注入。
    pub diagnostics_chars: usize,
    /// L2：终端快照合计；0 = 不注入。
    pub terminal_chars: usize,
    /// L3：预检索片段合计；0 = 关闭。
    pub snippets_chars: usize,
    /// L3：预检索条数。
    pub snippet_count: usize,
    /// L4：压缩摘要输出上限。
    pub history_summary_chars: usize,
    /// 环境快照顶层条目数。
    pub snapshot_entries: usize,
    /// `git status --porcelain` 注入行数；0 = 不注入。
    pub git_status_lines: usize,
}

impl ContextBudget {
    pub fn from_section(s: &ContextSection) -> Self {
        let chars = |t: u32| t as usize * CHARS_PER_TOKEN;
        Self {
            total_chars: chars(s.total_tokens),
            rules_chars: chars(s.rules_tokens),
            memory_chars: chars(s.memory_tokens),
            session_memory_chars: chars(s.session_memory_tokens),
            repo_map_chars: chars(s.repo_map_tokens),
            attachment_file_chars: chars(s.attachment_file_tokens),
            attachments_total_chars: chars(s.attachments_tokens),
            open_files_chars: chars(s.open_files_tokens),
            selections_chars: chars(s.selection_tokens),
            diagnostics_chars: chars(s.diagnostics_tokens),
            terminal_chars: chars(s.terminal_tokens),
            snippets_chars: chars(s.snippets_tokens),
            snippet_count: s.snippet_count as usize,
            history_summary_chars: chars(s.history_summary_tokens),
            snapshot_entries: s.snapshot_entries as usize,
            git_status_lines: s.git_status_lines as usize,
        }
    }

    /// L4 摘要的 token 上限（传给模型的 `max_output_tokens`）。
    pub fn history_summary_tokens(&self) -> u32 {
        (self.history_summary_chars / CHARS_PER_TOKEN) as u32
    }
}

impl Default for ContextBudget {
    fn default() -> Self {
        Self::from_section(&ContextSection::default())
    }
}

/// 总预算分配器：每层先问 `grant(layer_cap)` 拿到本层实际可用字符数，渲染后 `charge(used)`。
///
/// **单位是 Unicode 字符**（与 [`ContextBudget`] 一致）。记账请用 [`Self::charge_str`]，
/// **不要**传 `str::len()`（那是字节数）——中文场景下会让实际预算缩水到约 1/3。
#[derive(Debug)]
pub struct BudgetAllocator {
    /// `None` = 无总上限。
    remaining: Option<usize>,
}

impl BudgetAllocator {
    pub fn new(total_chars: usize) -> Self {
        Self {
            remaining: (total_chars > 0).then_some(total_chars),
        }
    }

    /// 本层可用**字符**数 = min(层上限, 剩余总量)。
    pub fn grant(&self, layer_cap: usize) -> usize {
        match self.remaining {
            Some(r) => layer_cap.min(r),
            None => layer_cap,
        }
    }

    /// 按**字符数**记账。绝大多数调用方应该用这个。
    pub fn charge(&mut self, used: usize) {
        if let Some(r) = &mut self.remaining {
            *r = r.saturating_sub(used);
        }
    }

    /// 按字符串的**字符数**记账（唯一正确的记账方式）。
    ///
    /// 存在的意义是把「`.len()` 是字节」这个坑堵死在类型层面：调用方不再有机会
    /// 手滑传字节数。
    pub fn charge_str(&mut self, text: &str) {
        self.charge(text.chars().count());
    }

    pub fn remaining(&self) -> Option<usize> {
        self.remaining
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_tokens_to_chars() {
        let s = ContextSection {
            rules_tokens: 100,
            total_tokens: 0,
            ..ContextSection::default()
        };
        let b = ContextBudget::from_section(&s);
        assert_eq!(b.rules_chars, 400);
        assert_eq!(b.total_chars, 0);
        assert_eq!(b.history_summary_tokens(), s.history_summary_tokens);
    }

    #[test]
    fn allocator_caps_by_remaining_total() {
        let mut a = BudgetAllocator::new(1000);
        assert_eq!(a.grant(600), 600);
        a.charge(600);
        assert_eq!(a.grant(600), 400, "second layer only gets what is left");
        a.charge(400);
        assert_eq!(a.grant(100), 0);
        let unlimited = BudgetAllocator::new(0);
        assert_eq!(unlimited.grant(999), 999);
        assert_eq!(unlimited.remaining(), None);
    }
}
