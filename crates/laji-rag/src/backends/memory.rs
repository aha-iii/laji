//! Memory recall backend：只读 `MemoryStore` + `plan_injection`，不含写入路径。

use std::sync::Arc;

use async_trait::async_trait;
use laji_core::{
    append_memory_ops, AgentResult, MemoryStore, RetrievalBackend, RetrievalHit, RetrievalQuery,
    RetrievalSource,
};
use laji_memory::{format_for_context, format_plan, plan_injection, MemoryPolicy};
use serde_json::json;

/// 按 query token 召回 memory 条目，格式化为 L0 段或作为 snippet 命中。
#[derive(Clone)]
pub struct MemoryRecallBackend {
    memory: Arc<dyn MemoryStore>,
    policy: MemoryPolicy,
}

impl MemoryRecallBackend {
    pub fn new(memory: Arc<dyn MemoryStore>, policy: MemoryPolicy) -> Self {
        Self { memory, policy }
    }

    /// 格式化为 prompt 注入段（L0 memory）。
    pub fn format_section(
        &self,
        workspace_id: &str,
        user_prompt: &str,
        max_chars: usize,
        coverage: &[laji_core::SessionCoverageRef],
    ) -> Option<String> {
        match self.memory.format_recall_with_coverage(
            workspace_id, user_prompt, max_chars, coverage,
        ) {
            Ok(Some(mens0)) if !mens0.is_empty() => {
                append_memory_ops(
                    "inject",
                    json!({
                        "workspace_id": workspace_id,
                        "source": "mens0_dual_path",
                        "inject_chars": mens0.len(),
                        "max_chars": max_chars,
                    }),
                );
                return Some(mens0);
            }
            Ok(_) if self.memory.has_identified_recall() => return None,
            Err(_) if self.memory.has_identified_recall() => {
                return self.format_pinned_only(workspace_id, max_chars);
            }
            _ => {}
        }
        let entries = self
            .memory
            .recall_for_workspace(
                workspace_id,
                user_prompt,
                self.policy.recall_top_k,
                self.policy.recall_min_score,
            )
            .ok()
            .filter(|e| !e.is_empty())
            .or_else(|| self.memory.list_for_workspace(workspace_id).ok())?;
        let plan = plan_injection(&entries, user_prompt, &self.policy);
        let formatted = format_plan(&plan, &self.policy, max_chars);
        if formatted.is_some() {
            let entry_ids: Vec<String> = plan.entries.iter().map(|e| e.id.clone()).collect();
            append_memory_ops(
                "inject",
                json!({
                    "workspace_id": workspace_id,
                    "user_prompt_preview": user_prompt.chars().take(160).collect::<String>(),
                    "entry_ids": entry_ids,
                    "inject_chars": formatted.as_ref().map(|s| s.len()).unwrap_or(0),
                    "max_chars": max_chars,
                }),
            );
        }
        formatted.or_else(|| self.format_pinned_only(workspace_id, max_chars))
    }

    /// 兼底：只取 pinned（`UserConfirmed` / `ToolResult` 且过置信阈）条目，与 query 无关。
    ///
    /// 为什么必须有无条件兼底：召回是 query 相关且带墙钟门，任一环节失败都会让整段记忆
    /// 消失；而 pinned 是用户亲手确认的持久事实，不该依赖一次召回是否成功。
    pub fn format_pinned_only(&self, workspace_id: &str, max_chars: usize) -> Option<String> {
        let entries = self.memory.list_for_workspace(workspace_id).ok()?;
        let pinned: Vec<laji_core::MemoryEntry> = entries
            .into_iter()
            .filter(|e| {
                !e.revoked
                    && matches!(
                        e.source,
                        laji_core::MemorySource::UserConfirmed
                            | laji_core::MemorySource::ToolResult
                    )
                    && e.confidence >= self.policy.verified_threshold
            })
            .collect();
        if pinned.is_empty() {
            return None;
        }
        let formatted = format_for_context(&pinned, self.policy.verified_threshold, max_chars)?;
        let entry_ids: Vec<String> = pinned.iter().map(|e| e.id.clone()).collect();
        append_memory_ops(
            "inject",
            json!({
                "workspace_id": workspace_id,
                "source": "pinned_fallback",
                "entry_ids": entry_ids,
                "entry_count": pinned.len(),
                "inject_chars": formatted.len(),
                "max_chars": max_chars,
            }),
        );
        Some(formatted)
    }
}

#[async_trait]
impl RetrievalBackend for MemoryRecallBackend {
    fn id(&self) -> &str {
        "memory"
    }

    fn supports(&self, _query: &RetrievalQuery) -> bool {
        true
    }

    async fn retrieve(&self, query: &RetrievalQuery) -> AgentResult<Vec<RetrievalHit>> {
        let entries = match self.memory.list_for_workspace(&query.workspace_id) {
            Ok(e) => e,
            Err(e) => return Err(e),
        };
        let plan = plan_injection(&entries, &query.user_prompt, &self.policy);
        let mut hits = Vec::new();
        for (rank, entry) in plan.entries.iter().enumerate() {
            let score = 1.0 / (rank as f64 + 1.0);
            hits.push(RetrievalHit {
                source: RetrievalSource::Memory,
                path: format!("memory://{}", entry.id),
                start_line: 0,
                end_line: 0,
                symbol: Some(entry.source.as_str().to_string()),
                score,
                text: entry.content.clone(),
            });
        }
        hits.truncate(query.budget.max_hits.max(1));
        Ok(hits)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::{MemoryEntry, MemorySource, MemoryWriteOutcome, MemoryWriteRequest};
    use std::path::Path;

    /// 只提供「读全部条目」的假 store；召回相关方法走 trait 默认（空）。
    struct FakeMemory {
        entries: Vec<MemoryEntry>,
    }

    impl MemoryStore for FakeMemory {
        fn list_active(&self, _workspace_id: &str) -> AgentResult<Vec<MemoryEntry>> {
            Ok(self.entries.clone())
        }

        fn list_for_workspace(&self, _workspace_id: &str) -> AgentResult<Vec<MemoryEntry>> {
            Ok(self.entries.clone())
        }

        fn get(&self, _id: &str) -> AgentResult<Option<MemoryEntry>> {
            Ok(None)
        }

        fn write(&self, _req: &MemoryWriteRequest) -> AgentResult<MemoryWriteOutcome> {
            Ok(MemoryWriteOutcome::Rejected {
                reason: "fake store: read-only".into(),
            })
        }

        fn revoke(&self, _id: &str) -> AgentResult<bool> {
            Ok(false)
        }

        fn supersede(
            &self,
            _old_id: &str,
            _req: &MemoryWriteRequest,
        ) -> AgentResult<MemoryWriteOutcome> {
            Ok(MemoryWriteOutcome::Rejected {
                reason: "fake store: read-only".into(),
            })
        }

        fn import_markdown_file(&self, _workspace_id: &str, _path: &Path) -> AgentResult<u32> {
            Ok(0)
        }

        fn export_markdown(&self, _workspace_id: &str, _path: &Path) -> AgentResult<()> {
            Ok(())
        }
    }

    fn entry(id: &str, content: &str, source: MemorySource, confidence: f32) -> MemoryEntry {
        MemoryEntry {
            id: id.into(),
            workspace_id: "ws".into(),
            content: content.into(),
            source,
            confidence,
            created_at_ms: 1_700_000_000_000,
            supersedes: None,
            revoked: false,
            tool_name: None,
            tool_call_id: None,
        }
    }

    fn backend(entries: Vec<MemoryEntry>) -> MemoryRecallBackend {
        MemoryRecallBackend::new(Arc::new(FakeMemory { entries }), MemoryPolicy::default())
    }

    #[test]
    fn pinned_survives_a_query_with_no_overlap() {
        // 回归：用户亲手确认的事实与当前提问毫无共同词时也必须注入。
        // 这条正是「在新会话里问同一件事，模型却说不知道」的直接原因：
        // 召回是按 query 打分的，一旦没有共同 token 就会把整段记忆弄丢。
        let b = backend(vec![entry(
            "m1",
            "本项目跑 Rust 测试必须走 WSL 并且加 -j 2，否则会 OOM",
            MemorySource::UserConfirmed,
            1.0,
        )]);
        let section = b
            .format_section("ws", "随便问一句完全不相干的问题 zzz", 4000, &[])
            .expect("pinned 条目必须产出记忆段");
        assert!(section.contains("-j 2"), "{section}");
    }

    #[test]
    fn pinned_only_fallback_keeps_pinned_and_drops_tentative() {
        // 兼底路径的职责边界：只拿 pinned（UserConfirmed/ToolResult 且过置信阈），
        // 会话摘要与低置信条目不得借兼底重新涌进来。
        let b = backend(vec![
            entry(
                "p1",
                "用户偏好：结论先给一句话，再给证据",
                MemorySource::UserConfirmed,
                1.0,
            ),
            entry(
                "d1",
                "Session \"1+1=?\": 2",
                MemorySource::SessionDigest,
                0.7,
            ),
            entry("s1", "也许用的是 redis", MemorySource::UserSaid, 0.8),
        ]);
        let section = b.format_pinned_only("ws", 4000).expect("应产出 pinned 段");
        assert!(section.contains("结论先给一句话"), "{section}");
        assert!(
            !section.contains("1+1=?"),
            "会话摘要不得进兼底段: {section}"
        );
        assert!(
            !section.contains("redis"),
            "未过阈条目不得进兼底段: {section}"
        );
    }

    #[test]
    fn pinned_only_fallback_is_none_without_pinned() {
        let b = backend(vec![entry(
            "d1",
            "Session \"x\": y",
            MemorySource::SessionDigest,
            0.7,
        )]);
        assert!(b.format_pinned_only("ws", 4000).is_none());
    }
}
