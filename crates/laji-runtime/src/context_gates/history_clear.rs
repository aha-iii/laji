//! 清闸（Clear Gate）：对历史做**可恢复**淘汰。
//!
//! 对应 Anthropic context editing 的 `clear_tool_uses` 语义：把过期的 `tool_result`
//! **内容**换成占位摘要，但**保留那条 `tool_use` 记录**——模型仍然知道「我调用过这个
//! 工具、参数是什么」，只是不再重读那份几十 KB 的原文。零推理成本，也不需要 LLM 调用。
//!
//! 被移除的原文经 [`laji_core::ClearRecord::original`] 交给上层持久化，
//! 因此这次淘汰是**可恢复**的——这是「任何不可逆压缩都带风险」这条铁律的落地方式。

use laji_core::{ChatMessage, ClearContext, ClearGate, ClearOutcome, ClearRecord};

use crate::compaction::{content_hash, PrunedToolRecord};

pub const TOOL_RESULT_CLEAR_GATE_ID: &str = "clear:tool-results";

/// 对超长 `tool_result` 做确定性 head/tail 淘汰。
#[derive(Debug, Clone, Copy)]
pub struct ToolResultClearGate {
    /// 单条 tool result 保留的**字符**顶；`0` = 用 [`ClearContext::max_result_chars`]。
    pub max_chars: usize,
}

impl ToolResultClearGate {
    pub fn new(max_chars: usize) -> Self {
        Self { max_chars }
    }
}

impl ClearGate for ToolResultClearGate {
    fn id(&self) -> &str {
        TOOL_RESULT_CLEAR_GATE_ID
    }

    fn priority(&self) -> i32 {
        0
    }

    fn apply(&self, messages: &mut [ChatMessage], ctx: &ClearContext<'_>) -> ClearOutcome {
        let max = if self.max_chars > 0 {
            self.max_chars
        } else {
            ctx.max_result_chars
        };
        if max == 0 {
            return ClearOutcome::default();
        }
        let (_saved, records) =
            crate::compaction::prune_tool_results(messages, max, ctx.keep_recent_turns);
        ClearOutcome {
            records: records
                .into_iter()
                .map(|r| ClearRecord {
                    gate_id: TOOL_RESULT_CLEAR_GATE_ID.to_string(),
                    anchor: r.call_id,
                    chars_before: r.chars_before as usize,
                    chars_after: r.chars_after as usize,
                    original: r.original_content,
                })
                .collect(),
        }
    }
}

/// 把清闸产出映射回剪枝记录，以复用既有的「落盘 + 事件 + cache 同步」链路
/// （[`crate::loop`] 里的 `emit_pruned_tool_events`）。
///
/// hash 必须用**原文**重算：`SessionToolCache::should_emit_prune` 靠 `(call_id, hash)`
/// 判断这条是否已落过盘；若拿截断后的正文算 hash，每轮都会判成「新内容」而反复写库。
pub fn to_pruned_records(outcome: &ClearOutcome) -> Vec<PrunedToolRecord> {
    outcome
        .records
        .iter()
        .map(|r| {
            let original = r.original.as_deref().unwrap_or_default();
            PrunedToolRecord {
                call_id: r.anchor.clone(),
                chars_before: r.chars_before as u32,
                chars_after: r.chars_after as u32,
                original_hash: content_hash(original),
                original_content: r.original.clone(),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::{ChatMessage, ClearContext};

    fn ctx() -> ClearContext<'static> {
        ClearContext {
            run_id: "r",
            keep_recent_turns: 2,
            max_result_chars: 100,
            budget_chars: 0,
        }
    }

    #[test]
    fn clears_long_tool_result_but_keeps_original_recoverable() {
        let mut msgs = vec![ChatMessage::tool_result("c1", "x".repeat(500))];
        let out = ToolResultClearGate::new(0).apply(&mut msgs, &ctx());
        assert_eq!(out.records.len(), 1);
        let rec = &out.records[0];
        assert_eq!(rec.anchor, "c1", "调用标识必须保留");
        assert!(rec.chars_before > rec.chars_after);
        assert!(rec.recoverable(), "原文必须可恢复");
        assert_eq!(rec.original.as_ref().unwrap().chars().count(), 500);
        assert!(out.saved_chars() > 0);
    }

    #[test]
    fn leaves_short_results_untouched() {
        let mut msgs = vec![ChatMessage::tool_result("c1", "short")];
        let out = ToolResultClearGate::new(0).apply(&mut msgs, &ctx());
        assert!(out.is_empty());
        assert_eq!(msgs[0].content, "short");
    }

    #[test]
    fn mapping_to_pruned_records_hashes_the_original_text() {
        let mut msgs = vec![ChatMessage::tool_result("c1", "x".repeat(500))];
        let out = ToolResultClearGate::new(0).apply(&mut msgs, &ctx());
        let records = to_pruned_records(&out);
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].call_id, "c1");
        assert_eq!(
            records[0].original_hash,
            content_hash(&"x".repeat(500)),
            "hash 必须按原文算，否则每轮都会重复落盘"
        );
        assert!(records[0].original_content.is_some());
    }

    #[test]
    fn second_round_is_a_no_op() {
        let mut msgs = vec![ChatMessage::tool_result("c1", "x".repeat(500))];
        assert_eq!(
            ToolResultClearGate::new(0)
                .apply(&mut msgs, &ctx())
                .records
                .len(),
            1
        );
        assert!(
            ToolResultClearGate::new(0)
                .apply(&mut msgs, &ctx())
                .is_empty(),
            "清闸每轮都跑，必须幂等：已清过的正文长度已落回阈值内"
        );
    }
}
