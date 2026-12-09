//! Run 终态的 LLM 事实抽取：把「用户到底说过什么」交给一次小模型调用。
//!
//! 规则式抽取（`laji_memory::extract_candidates`）只认一张 20 个触发词的表（`记住` /
//! `我喜欢` / `务必` …）。真实对话里几乎不命中——生产库实测 1519 次抽取产出 **0** 条事实，
//! 语义层因此长期停在 27 条，用户观感就是「没有记忆」。本模块替换这一步：
//!
//! - **只发对话**：用户 / 助手正文按尾部截断进 prompt，工具结果与系统提示不进；
//! - **不只是 ADD**：模型可返回 `UPDATE`（改一条旧记忆 → [`MemoryStore::supersede`]）/
//!   `FORGET`（作废 → [`MemoryStore::revoke`]），对应「我说的那个不算了」；
//! - **静默失败**：模型超时 / 输出非法 / 网络错只落审计，绝不影响 Run 终态；
//! - **过同一道内容门**：候选仍走 [`laji_memory::AdmissionPolicy`]，运行噪声进不来。
//!
//! 与 `memory_induction` 的分工：归纳做的是「跨会话画像」，材料是摘要行、周期触发；
//! 本模块只管**这一次 Run 里用户亲口说的事实**，随 Run 终态触发。

use std::sync::Arc;
use std::time::Duration;

use futures::StreamExt;
use laji_core::{
    append_memory_ops, AgentResult, ChatMessage, MemorySource, MemoryStore, MemoryWriteOutcome,
    MemoryWriteRequest, ModelChunk, ModelClient, ModelConfig, Role,
};
use laji_memory::{Admission, AdmissionPolicy};
use serde_json::{json, Value};
use tracing::{debug, info, warn};

use crate::memory_induction::ModelCaller;

pub use laji_memory::FactExtractConfig;

/// 抽取产物的标记：写进 `MemoryWriteRequest::tool_name`，与用户 `remember`、归纳区分。
pub const EXTRACT_WRITER: &str = "memory_extract_llm";

/// 送进 prompt 的「已知记忆」条数上限（供模型挑 `UPDATE` / `FORGET` 的目标）。
const KNOWN_MAX_ENTRIES: usize = 40;
/// 单条已知记忆的截断长度（只让模型认出是哪条，不需要全文）。
const KNOWN_TEXT_CHARS: usize = 120;
/// 单条消息进 prompt 的截断长度。
const MESSAGE_TEXT_CHARS: usize = 600;

/// 模型能返回的三种动作。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExtractAction {
    /// 新事实。
    Add,
    /// 改写一条已有记忆（`target_id` 必填）。
    Update,
    /// 作废一条已有记忆（`target_id` 必填）。
    Forget,
}

/// 解析产物的一条。
#[derive(Debug, Clone, PartialEq)]
pub struct ExtractedFact {
    pub action: ExtractAction,
    pub text: String,
    pub target_id: Option<String>,
    pub confidence: f32,
}

/// 一次抽取的统计（同时用于审计与测试断言）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct FactExtractOutcome {
    pub facts: usize,
    pub written: usize,
    pub updated: usize,
    pub forgotten: usize,
    pub duplicates: usize,
    pub rejected: usize,
    /// 非 `None` = 这次没跑或跑挂了，值是原因（审计用）。
    pub skipped: Option<String>,
}

const EXTRACT_SYSTEM: &str = "You are a long-term memory extractor. You read a conversation and \
answer with the single JSON object the user asks for: no prose, no markdown fences.";

/// 拼 prompt：`known` 是现有记忆的 `id | 内容` 清单，`transcript` 是裁剪后的对话。
pub fn extract_prompt(transcript: &str, known: &str) -> String {
    format!(
        "Read the conversation and extract DURABLE facts about the USER that a future session \
would need. A durable fact is something still true tomorrow: identity, preferences, \
constraints, project decisions, corrections the user made to your work.\n\
\n\
Rules:\n\
- Only what the user stated, or decisions the user explicitly accepted. Never infer from \
your own answers or from tool output.\n\
- One line per fact, self-contained, in the user's own language, at most 200 characters.\n\
- Skip: questions, task chatter, code, file contents, temporary state, secrets/tokens/passwords.\n\
- UPDATE = the user changed something already in KNOWN MEMORY; set `id` to that entry.\n\
- FORGET = the user said something in KNOWN MEMORY is no longer true; set `id`.\n\
- If a fact already exists in KNOWN MEMORY unchanged, do not emit it again.\n\
- `confidence` is 0..1: how sure you are this is a durable user fact.\n\
- Nothing durable happened -> {{\"facts\":[]}}.\n\
\n\
KNOWN MEMORY (id | content):\n{known}\n\
\n\
CONVERSATION:\n{transcript}\n\
\n\
Answer with JSON only: \
{{\"facts\":[{{\"action\":\"ADD\",\"text\":\"...\",\"confidence\":0.9}}]}}"
    )
}

/// 判断 `Role::User` 消息是否为运行时合成的上下文/任务状态/摘要注入（非真实用户发言）。
fn is_synthetic_user_message(text: &str) -> bool {
    text.starts_with("[Context]\n")
        || text == "[Context]"
        || text.starts_with("[Task state]\n")
        || text == "[Task state]"
        || text.starts_with("[Session summary")
        || text.starts_with("[Conversation summary]")
}

/// 把对话裁成 prompt 里的 `transcript`，返回 `(文本, 用户消息条数)`。
///
/// 保**尾部**：结论和纠正通常出现在后半段；超长对话丢掉最早的开场白比丢掉结尾好。
pub fn transcript_of(messages: &[ChatMessage], max_chars: usize) -> (String, usize) {
    let mut lines: Vec<String> = Vec::new();
    let mut user_messages = 0usize;
    for message in messages {
        let text = message.content.trim();
        if text.is_empty() {
            continue;
        }
        let speaker = match message.role {
            Role::User => {
                if is_synthetic_user_message(text) {
                    continue;
                }
                user_messages += 1;
                "用户"
            }
            Role::Assistant => "助手",
            Role::System | Role::Tool => continue,
        };
        let clipped: String = text.chars().take(MESSAGE_TEXT_CHARS).collect();
        lines.push(format!("{speaker}: {clipped}"));
    }
    let mut out = String::new();
    for line in lines.iter().rev() {
        let need = line.chars().count() + 1;
        if out.chars().count() + need > max_chars {
            break;
        }
        out.insert_str(0, &format!("{line}\n"));
    }
    (out, user_messages)
}

/// 已知记忆清单（`id | 内容`），只给模型做 `UPDATE` / `FORGET` 的目标定位。
pub fn known_memory_block(entries: &[laji_core::MemoryEntry]) -> String {
    if entries.is_empty() {
        return "(empty)".to_string();
    }
    entries
        .iter()
        .take(KNOWN_MAX_ENTRIES)
        .map(|entry| {
            let text: String = entry.content.chars().take(KNOWN_TEXT_CHARS).collect();
            format!("{} | {}", entry.id, text)
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 容错解析：模型常带 ```json 围栏或前后废话，取第一个 `{` 到最后一个 `}` 再解。
pub fn parse_extract_output(raw: &str) -> AgentResult<Vec<ExtractedFact>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(laji_core::AgentError::Other("empty model output".into()));
    }
    let (Some(start), Some(end)) = (trimmed.find('{'), trimmed.rfind('}')) else {
        return Err(laji_core::AgentError::Other(
            "no JSON object in model output".into(),
        ));
    };
    if end <= start {
        return Err(laji_core::AgentError::Other(
            "malformed JSON object in model output".into(),
        ));
    }
    let value: Value = serde_json::from_str(&trimmed[start..=end])
        .map_err(|e| laji_core::AgentError::Other(format!("model output is not JSON: {e}")))?;
    let items = value
        .get("facts")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut facts = Vec::new();
    for item in items {
        let Some(text) = item.get("text").and_then(Value::as_str) else {
            continue;
        };
        let text = text.trim().to_string();
        if text.is_empty() {
            continue;
        }
        let action = match item.get("action").and_then(Value::as_str).unwrap_or("ADD") {
            value if value.eq_ignore_ascii_case("update") => ExtractAction::Update,
            value if value.eq_ignore_ascii_case("forget") => ExtractAction::Forget,
            _ => ExtractAction::Add,
        };
        let target_id = item
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string);
        let confidence = item
            .get("confidence")
            .and_then(Value::as_f64)
            .map(|c| c.clamp(0.0, 1.0) as f32)
            .unwrap_or(0.7);
        facts.push(ExtractedFact {
            action,
            text,
            target_id,
            confidence,
        });
    }
    Ok(facts)
}

fn audit(kind: &'static str, payload: Value) {
    append_memory_ops(kind, payload);
}

/// 抽取专用的真实模型调用点：单轮、低温、无工具，system prompt 用 [`EXTRACT_SYSTEM`]。
///
/// 不能复用 `memory_induction::model_caller`：它写死了归纳自己的 system prompt，
/// 拿它跑抽取等于把请求伪装成归纳（mock 断言与日志都会认错人）。
pub fn extract_model_caller(client: Arc<dyn ModelClient>, config: ModelConfig) -> Box<ModelCaller> {
    let mut config = config;
    if config.max_output_tokens == 0 {
        // 抽取输出只有一个小 JSON，不需要大预算。
        config.max_output_tokens = 512;
    }
    config.temperature = Some(0.0);
    config.require_tool_call = false;
    Box::new(move |prompt: String| {
        let client = client.clone();
        let config = config.clone();
        Box::pin(async move {
            let messages = vec![
                ChatMessage::system(EXTRACT_SYSTEM),
                ChatMessage::user(prompt),
            ];
            let mut stream = client.chat_stream(&messages, &[], &config).await?;
            let mut text = String::new();
            while let Some(chunk) = stream.next().await {
                match chunk? {
                    ModelChunk::TextDelta(delta) => text.push_str(&delta),
                    ModelChunk::Done { .. } => break,
                    _ => {}
                }
            }
            Ok(text)
        })
    })
}

/// 跑一次抽取：调模型 → 解析 → 过内容门 → 写入。
///
/// 任何失败都只记一条审计 + `Ok(skipped)`：Run 已经结束了，记忆写不进去
/// 不该让 `post_run_memory_maintenance` 打 warn 日志刷屏。
pub async fn run_fact_extract(
    memory: &dyn MemoryStore,
    workspace_id: &str,
    run_id: &str,
    messages: &[ChatMessage],
    config: &FactExtractConfig,
    call_model: &ModelCaller,
) -> AgentResult<FactExtractOutcome> {
    let mut outcome = FactExtractOutcome::default();
    if !config.enabled {
        outcome.skipped = Some("disabled in config".into());
        return Ok(outcome);
    }
    let (transcript, user_messages) = transcript_of(messages, config.max_input_chars);
    if user_messages < config.min_user_messages {
        outcome.skipped = Some(format!("only {user_messages} user messages"));
        return Ok(outcome);
    }
    if transcript.trim().is_empty() {
        outcome.skipped = Some("empty transcript".into());
        return Ok(outcome);
    }
    let known = memory
        .list_active(workspace_id)
        .map(|entries| known_memory_block(&entries))
        .unwrap_or_else(|_| "(unavailable)".to_string());
    let prompt = extract_prompt(&transcript, &known);

    let call = call_model(prompt);
    let raw = match tokio::time::timeout(Duration::from_secs(config.timeout_secs), call).await {
        Ok(Ok(text)) => text,
        Ok(Err(e)) => {
            warn!(run_id, error = %e, "memory extract: model call failed");
            audit(
                "extract_llm",
                json!({
                    "workspace_id": workspace_id,
                    "run_id": run_id,
                    "status": "model_error",
                    "reason": e.to_string(),
                    "model": config.model,
                }),
            );
            outcome.skipped = Some(format!("model error: {e}"));
            return Ok(outcome);
        }
        Err(_) => {
            warn!(
                run_id,
                timeout = config.timeout_secs,
                "memory extract: model call timed out"
            );
            audit(
                "extract_llm",
                json!({
                    "workspace_id": workspace_id,
                    "run_id": run_id,
                    "status": "timeout",
                    "timeout_secs": config.timeout_secs,
                    "model": config.model,
                }),
            );
            outcome.skipped = Some("timeout".into());
            return Ok(outcome);
        }
    };

    let facts = match parse_extract_output(&raw) {
        Ok(facts) => facts,
        Err(e) => {
            warn!(run_id, error = %e, "memory extract: unparseable model output");
            audit(
                "extract_llm",
                json!({
                    "workspace_id": workspace_id,
                    "run_id": run_id,
                    "status": "parse_error",
                    "reason": e.to_string(),
                    "model": config.model,
                    "raw_preview": raw.chars().take(200).collect::<String>(),
                }),
            );
            outcome.skipped = Some(format!("parse error: {e}"));
            return Ok(outcome);
        }
    };
    outcome.facts = facts.len();

    let admission = AdmissionPolicy::default();
    for fact in facts.into_iter().take(config.max_facts) {
        if fact.confidence < config.min_confidence {
            debug!(
                run_id,
                confidence = fact.confidence,
                "memory extract: dropped low-confidence fact"
            );
            outcome.rejected += 1;
            continue;
        }
        let request = MemoryWriteRequest {
            workspace_id: workspace_id.to_string(),
            content: fact.text.clone(),
            source: MemorySource::UserSaid,
            confidence: Some(fact.confidence),
            tool_name: Some(EXTRACT_WRITER.to_string()),
            tool_call_id: None,
            user_confirmed_inferred: false,
        };
        // 与规则式抽取共用同一道内容门：运行噪声 / 纯数字 / 半句 / 过程叙述照样进不来。
        // FORGET 只按 id 作废、不写入任何内容，所以不过内容门（否则「不再用 MySQL」这类
        // 短句子会被当成「过短」拦掉，用户永远删不掉东西）。
        if !matches!(fact.action, ExtractAction::Forget) {
            if let Admission::Reject { rule, reason } = admission.evaluate_request(&request) {
                debug!(run_id, rule, reason = %reason, "memory extract: rejected by admission");
                audit(
                    "admission_reject",
                    json!({
                        "workspace_id": workspace_id,
                        "source": "extract_llm",
                        "rule": rule,
                        "reason": reason,
                        "content_preview": fact.text.chars().take(200).collect::<String>(),
                    }),
                );
                outcome.rejected += 1;
                continue;
            }
        }
        match fact.action {
            ExtractAction::Add => match memory.write(&request)? {
                MemoryWriteOutcome::Appended { .. } => outcome.written += 1,
                MemoryWriteOutcome::Duplicate { .. } => outcome.duplicates += 1,
                MemoryWriteOutcome::Deferred { .. } => outcome.duplicates += 1,
                MemoryWriteOutcome::Rejected { .. } | MemoryWriteOutcome::Conflict { .. } => {
                    outcome.rejected += 1;
                }
            },
            ExtractAction::Update => match fact.target_id.as_deref() {
                Some(target) => match memory.supersede(target, &request)? {
                    MemoryWriteOutcome::Rejected { .. } | MemoryWriteOutcome::Conflict { .. } => {
                        outcome.rejected += 1;
                    }
                    _ => outcome.updated += 1,
                },
                // 说要改一条但没给 id：当成新事实收下，比丢掉好。
                None => match memory.write(&request)? {
                    MemoryWriteOutcome::Appended { .. } => outcome.written += 1,
                    _ => outcome.rejected += 1,
                },
            },
            ExtractAction::Forget => match fact.target_id.as_deref() {
                Some(target) if memory.revoke(target)? => outcome.forgotten += 1,
                _ => outcome.rejected += 1,
            },
        }
    }

    info!(
        run_id,
        facts = outcome.facts,
        written = outcome.written,
        updated = outcome.updated,
        forgotten = outcome.forgotten,
        rejected = outcome.rejected,
        "memory extract (llm) finished"
    );
    audit(
        "extract_llm",
        json!({
            "workspace_id": workspace_id,
            "run_id": run_id,
            "status": "ok",
            "facts_extracted": outcome.facts,
            "facts_written": outcome.written,
            "facts_updated": outcome.updated,
            "facts_forgotten": outcome.forgotten,
            "duplicates": outcome.duplicates,
            "rejected": outcome.rejected,
            "model": config.model,
        }),
    );
    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::{AgentError, DeferredMemory, MemoryEntry};
    use std::path::Path;
    use std::sync::Mutex;

    fn msg(role: Role, content: &str) -> ChatMessage {
        let mut message = ChatMessage::user(content);
        message.role = role;
        message
    }

    #[test]
    fn transcript_keeps_tail_and_skips_tool_roles() {
        let messages = vec![
            msg(Role::User, "第一句"),
            msg(Role::Tool, "工具输出不该出现"),
            msg(Role::Assistant, "好的"),
            msg(Role::User, "第二句"),
        ];
        let (text, user_count) = transcript_of(&messages, 1_000);
        assert_eq!(user_count, 2);
        assert!(!text.contains("工具输出不该出现"));
        assert!(text.contains("第一句") && text.contains("第二句"));

        // 预算只够尾部：最早的行先被丢。每行约 8 字符，16 刚好装两行。
        let (short, _) = transcript_of(&messages, 16);
        assert!(!short.contains("第一句"), "超预算时应丢最早的行: {short}");
        assert!(short.contains("第二句"), "尾部必须保留: {short}");
    }

    #[test]
    fn parse_accepts_fenced_json_and_clamps_confidence() {
        let raw = "```json\n{\"facts\":[{\"action\":\"add\",\"text\":\"用户偏好 Rust\",\
                   \"confidence\":1.7},{\"action\":\"FORGET\",\"id\":\"m1\",\"text\":\"旧偏好\"}]}\n```";
        let facts = parse_extract_output(raw).expect("应能解析");
        assert_eq!(facts.len(), 2);
        assert_eq!(facts[0].action, ExtractAction::Add);
        assert_eq!(facts[0].confidence, 1.0, "越界置信度要夹到 0..1");
        assert_eq!(facts[1].action, ExtractAction::Forget);
        assert_eq!(facts[1].target_id.as_deref(), Some("m1"));
    }

    #[test]
    fn parse_rejects_garbage_without_panicking() {
        assert!(parse_extract_output("").is_err());
        assert!(parse_extract_output("我不知道").is_err());
        assert!(parse_extract_output("{").is_err());
        // 合法 JSON 但没有 facts 字段 = 空结果，不是错误。
        let facts = parse_extract_output("{\"other\":1}").expect("空结果不该报错");
        assert!(facts.is_empty());
    }

    #[derive(Default)]
    struct FakeMemory {
        writes: Mutex<Vec<String>>,
        superseded: Mutex<Vec<String>>,
        revoked: Mutex<Vec<String>>,
    }

    impl MemoryStore for FakeMemory {
        fn list_active(&self, _workspace_id: &str) -> AgentResult<Vec<MemoryEntry>> {
            Ok(Vec::new())
        }
        fn list_for_workspace(&self, _workspace_id: &str) -> AgentResult<Vec<MemoryEntry>> {
            Ok(Vec::new())
        }
        fn get(&self, _id: &str) -> AgentResult<Option<MemoryEntry>> {
            Ok(None)
        }
        fn write(&self, req: &MemoryWriteRequest) -> AgentResult<MemoryWriteOutcome> {
            self.writes.lock().unwrap().push(req.content.clone());
            Ok(MemoryWriteOutcome::Appended { id: "new".into() })
        }
        fn revoke(&self, id: &str) -> AgentResult<bool> {
            self.revoked.lock().unwrap().push(id.to_string());
            Ok(true)
        }
        fn supersede(
            &self,
            old_id: &str,
            _req: &MemoryWriteRequest,
        ) -> AgentResult<MemoryWriteOutcome> {
            self.superseded.lock().unwrap().push(old_id.to_string());
            Ok(MemoryWriteOutcome::Appended { id: "new".into() })
        }
        fn import_markdown_file(&self, _w: &str, _p: &Path) -> AgentResult<u32> {
            Ok(0)
        }
        fn export_markdown(&self, _w: &str, _p: &Path) -> AgentResult<()> {
            Ok(())
        }
        fn list_deferred(&self, _workspace_id: &str) -> AgentResult<Vec<DeferredMemory>> {
            Ok(Vec::new())
        }
    }

    #[tokio::test]
    async fn routes_add_update_and_forget_to_the_right_store_call() {
        let memory = FakeMemory::default();
        let model: Box<ModelCaller> = Box::new(|_prompt: String| {
            Box::pin(async move {
                Ok("{\"facts\":[\
                    {\"action\":\"ADD\",\"text\":\"用户养了两只猫，一只叫煤球，另一只叫年糕，都是橘猫\",\"confidence\":0.9},\
                    {\"action\":\"UPDATE\",\"id\":\"m7\",\"text\":\"用户数据库已从 MySQL 迁到 Postgres\",\"confidence\":0.9},\
                    {\"action\":\"FORGET\",\"id\":\"m9\",\"text\":\"用户不再使用 MySQL\",\"confidence\":0.9},\
                    {\"action\":\"ADD\",\"text\":\"用户可能喜欢海边\",\"confidence\":0.1}]}"
                    .to_string())
            })
        });
        let config = FactExtractConfig::default();
        let messages = vec![
            msg(Role::User, "我养了两只猫，一只叫煤球，一只叫年糕"),
            msg(Role::Assistant, "记下了，两只猫"),
            msg(Role::User, "数据库换成 Postgres 了，MySQL 不用了"),
        ];
        let outcome = run_fact_extract(&memory, "/ws", "run1", &messages, &config, &model)
            .await
            .expect("抽取不该让 Run 失败");

        assert_eq!(outcome.written, 1, "ADD 应写入");
        assert_eq!(outcome.updated, 1, "UPDATE 应走 supersede");
        assert_eq!(outcome.forgotten, 1, "FORGET 应走 revoke");
        assert_eq!(outcome.rejected, 1, "低置信度应被丢");
        assert_eq!(memory.superseded.lock().unwrap().as_slice(), ["m7"]);
        assert_eq!(memory.revoked.lock().unwrap().as_slice(), ["m9"]);
        assert_eq!(memory.writes.lock().unwrap().len(), 1, "只写 ADD 那条");
    }

    #[tokio::test]
    async fn short_runs_and_broken_models_skip_without_error() {
        let memory = FakeMemory::default();
        let config = FactExtractConfig::default();
        let broken: Box<ModelCaller> =
            Box::new(|_p: String| Box::pin(async move { Ok("not json".to_string()) }));

        // 只有 1 条用户消息 → 不叫模型。
        let thin = vec![msg(Role::User, "好")];
        let outcome = run_fact_extract(&memory, "/ws", "r", &thin, &config, &broken)
            .await
            .unwrap();
        assert!(outcome.skipped.is_some());
        assert_eq!(outcome.facts, 0);

        // 输出非法 → 记 skipped，不报错。
        let messages = vec![
            msg(Role::User, "第一句用户消息"),
            msg(Role::User, "第二句用户消息"),
        ];
        let outcome = run_fact_extract(&memory, "/ws", "r", &messages, &config, &broken)
            .await
            .unwrap();
        assert!(outcome.skipped.unwrap().contains("parse error"));
        assert!(memory.writes.lock().unwrap().is_empty());

        // 模型报错 → 同样静默。
        let failing: Box<ModelCaller> =
            Box::new(|_p: String| Box::pin(async move { Err(AgentError::Other("boom".into())) }));
        let outcome = run_fact_extract(&memory, "/ws", "r", &messages, &config, &failing)
            .await
            .unwrap();
        assert!(outcome.skipped.unwrap().contains("model error"));
    }

    #[test]
    fn transcript_of_skips_synthetic_context_and_task_state_user_messages() {
        let messages = vec![
            msg(Role::User, "[Context]\nWorkspace: /repo\nBranch: main"),
            msg(Role::User, "[Task state]\n- todo 1"),
            msg(Role::User, "真正的用户消息"),
            msg(Role::Assistant, "收到"),
        ];
        let (transcript, user_count) = transcript_of(&messages, 4000);
        assert_eq!(user_count, 1);
        assert!(!transcript.contains("[Context]"));
        assert!(!transcript.contains("[Task state]"));
        assert!(transcript.contains("真正的用户消息"));
    }
}
