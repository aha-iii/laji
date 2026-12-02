//! 里程碑触发压缩：写操作 / shell 成功后下一 query 可主动 compact（不等 token 阈值）。

use laji_core::{ChatMessage, ToolDefinition, ToolKind};

use super::stale_read;
use super::CompactionConfig;

/// Run 内里程碑状态；写类 tool 成功后置 pending。
#[derive(Debug, Default)]
pub struct MilestoneCompactState {
    pub pending: bool,
}

impl MilestoneCompactState {
    pub fn note_tool_finished(&mut self, kind: Option<ToolKind>, ok: bool) {
        if !ok {
            return;
        }
        if kind.is_some_and(|k| k != ToolKind::ReadOnly) {
            self.pending = true;
        }
    }

    pub fn take_pending(&mut self) -> bool {
        std::mem::take(&mut self.pending)
    }
}

impl CompactionConfig {
    /// 里程碑 pending 且存在可压缩 plan 时触发 LLM 摘要。
    pub fn should_milestone_compact(
        &self,
        messages: &[ChatMessage],
        _tools: &[ToolDefinition],
    ) -> bool {
        if !self.compact_on_milestone || !self.enabled() {
            return false;
        }
        stale_read::plan::plan(messages, self.keep_recent_turns).is_some()
    }
}
