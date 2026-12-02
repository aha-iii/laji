//! Handoff 与 user prompt 组装。

use laji_core::{AgentError, AgentResult, HandoffFact, HandoffPack};
use laji_orchestration::serialize_handoff;

use laji_core::SubagentSpawnRequest;

/// UI / 卡片短标题截断（`max_len` 为字节上限）。按 UTF-8 字符边界切开，避免中文 panic。
pub fn truncate_description(text: &str, max_len: usize) -> String {
    let trimmed = text.trim();
    if trimmed.len() <= max_len {
        return trimmed.to_string();
    }
    let ellipsis = "…";
    let budget = max_len.saturating_sub(ellipsis.len());
    let end = trimmed
        .char_indices()
        .map(|(i, _)| i)
        .take_while(|&i| i <= budget)
        .last()
        .unwrap_or(0);
    format!("{}{ellipsis}", &trimmed[..end])
}

/// 由 spawn 请求组装子 agent 的派单包。
///
/// 内容**全部**来自工具入参（任务 / 事实 / 约束 / 期望输出）：父 agent 传给这个工具的
/// 东西，就是它想传给子 agent 的全部。这里刻意不再从任何共享状态取数——曾经从
/// `TaskState` 读的那份 `confirmed_facts` 由于没有任何写入方而恒为空，等于白读。
pub fn handoff_pack_from_request(req: &SubagentSpawnRequest) -> HandoffPack {
    let mut constraints: Vec<String> = Vec::new();
    for c in &req.constraints {
        let t = c.trim();
        if !t.is_empty() && !constraints.iter().any(|x| x == t) {
            constraints.push(t.to_string());
        }
    }
    let mut facts: Vec<HandoffFact> = Vec::new();
    for f in &req.facts {
        let key = f.key.trim();
        // 同一 key 只保留第一条：后写的视为重复，不做覆盖（覆盖语义含糊时，
        // 保留父 agent 先声明的更可预期）。
        if key.is_empty() || facts.iter().any(|x| x.key == key) {
            continue;
        }
        facts.push(HandoffFact {
            key: key.to_string(),
            value: f.value.trim().to_string(),
        });
    }
    HandoffPack {
        goal: req.task.trim().to_string(),
        facts,
        constraints,
        output_schema_hint: req
            .output
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
    }
}

/// Handoff JSON + task → 子 Run user prompt。
///
/// 子 agent 的结论会作为**工具返回值**回到父 agent（同步走 `builtin:subagent`，
/// 异步走 `builtin:wait_subagent`，两者都返回 `SubagentOutcome.summary`），
/// 因此这里不要求它输出任何结构化块——把结论正常写清楚即可。
pub fn build_user_prompt(pack: &HandoffPack, task: &str) -> AgentResult<String> {
    match serialize_handoff(pack) {
        Ok(json) => Ok(format!(
            "# Handoff pack\n\n```json\n{json}\n```\n\n## Your task\n\n{}",
            task.trim()
        )),
        Err(e) => Err(AgentError::Other(format!("handoff serialize: {e}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::SubagentKind;

    #[test]
    fn handoff_pack_carries_goal_facts_and_constraints() {
        let req = SubagentSpawnRequest {
            task: "find auth".into(),
            description: None,
            kind: SubagentKind::Explore,
            isolation: laji_core::SubagentIsolation::Handoff,
            max_turns: None,
            preset: None,
            agent: None,
            constraints: vec!["read-only".into(), " read-only ".into(), "".into()],
            output: Some("summary".into()),
            context_paths: vec![],
            facts: vec![
                laji_core::SubagentFactInput {
                    key: "scope".into(),
                    value: "lib/".into(),
                },
                laji_core::SubagentFactInput {
                    key: "scope".into(),
                    value: "duplicate-dropped".into(),
                },
                laji_core::SubagentFactInput {
                    key: "  ".into(),
                    value: "blank-key-dropped".into(),
                },
            ],
            mode: laji_core::SubagentExecutionMode::Sync,
        };
        let pack = handoff_pack_from_request(&req);
        assert_eq!(pack.goal, "find auth");
        assert_eq!(
            pack.constraints,
            vec!["read-only".to_string()],
            "约束去重且去空"
        );
        assert_eq!(pack.facts.len(), 1, "同 key 只留第一条；空 key 丢弃");
        assert_eq!(pack.facts[0].key, "scope");
        assert_eq!(pack.facts[0].value, "lib/");
        assert_eq!(pack.output_schema_hint.as_deref(), Some("summary"));
    }

    #[test]
    fn truncate_description_does_not_panic_on_multibyte_char_boundary() {
        let task = "用网络搜索查询「苏州」今天的天气。只需简单结论：天气状况（晴/阴/雨）、气温范围、风力、空气质量。信息差不多即可，不必深挖。用简短中文列出结论，注明数据来源。";
        let out = truncate_description(task, 80);
        assert!(out.ends_with('…'));
        assert!(out.is_char_boundary(out.len()));
        assert!(!out.contains('\u{FFFD}'));
        assert!(out.starts_with("用网络搜索查询"));
    }

    #[test]
    fn truncate_description_keeps_short_ascii() {
        assert_eq!(truncate_description("find auth", 80), "find auth");
    }

    #[test]
    fn user_prompt_has_task_and_no_structured_block_requirement() {
        let pack = HandoffPack {
            goal: "g".into(),
            facts: vec![],
            constraints: vec![],
            output_schema_hint: None,
        };
        let prompt = build_user_prompt(&pack, "do the thing").unwrap();
        assert!(prompt.contains("do the thing"));
        assert!(prompt.contains("# Handoff pack"));
        assert!(
            !prompt.contains("<handoff>"),
            "结论改走工具返回值回流，不该再要求子 agent 输出结构化块"
        );
    }
}
