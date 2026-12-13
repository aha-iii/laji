use serde::{Deserialize, Serialize};

/// 与 Chat Completions / Anthropic Messages 对齐的角色。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    System,
    User,
    Assistant,
    Tool,
}

/// LLM 返回的 tool call 摘要，写入 assistant 消息供下一轮对话。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCallRecord {
    pub id: String,
    pub name: String,
    pub arguments_json: String,
}

/// 单条消息的内容块；与 OpenAI Chat `content[]` / Anthropic blocks 对齐。
///
/// 文本仍同步在 [`ChatMessage::content`] 以兼容现有 compaction / snip 路径；
/// Vision 图片仅出现在 `parts`（[`ChatMessage::provider_parts`] 合并二者）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ContentPart {
    Text {
        text: String,
    },
    Image {
        mime_type: String,
        #[serde(flatten)]
        source: ImageSource,
    },
}

/// Vision 图片来源；持久化时优先 `workspace_path`，不存 base64（见 spec §17）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "source", rename_all = "snake_case")]
pub enum ImageSource {
    /// base64 标准编码，不含 `data:` 前缀；用于工具结果或小图 cache。
    InlineBase64 { data: String },
    /// workspace 相对路径（`/` 分隔）；发请求前由 `laji-media` materialize。
    WorkspacePath { path: String },
}

/// 统一对话消息；`laji-model` 负责厂商格式转换。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: Role,
    /// 主文本正文；compaction / grep 仍使用此字段。
    pub content: String,
    /// Vision 等非文本块；不含重复 Text（Text 在 `content`）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<ContentPart>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCallRecord>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    /// Run-local event cursor immediately before this assistant's tool batch was dispatched.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_batch_after_seq: Option<u64>,
    /// 模型推理 / 思考正文（DeepSeek `reasoning_content`、Anthropic `thinking`）。
    ///
    /// **必须随 assistant 消息回传给模型**：thinking 模式下一旦发生过 tool call，
    /// 后续请求缺少该字段会被直接拒绝（DeepSeek 报 400 "reasoning_content must be
    /// passed back"）。因此这里存的是协议要求回传的状态，而不只是展示用的副本。
    /// 不参与 compaction 的正文计量（`content` 才是对话正文）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_content: Option<String>,
    /// Anthropic extended thinking 块的加密签名；与 `reasoning_content` 成对原样回传，
    /// 否则多轮 `tool_use` 触发 400。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_signature: Option<String>,
    /// Anthropic `redacted_thinking` 块的不透明载荷；多轮 `tool_use` 必须原样回传。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub redacted_thinking: Vec<String>,
}

impl ChatMessage {
    pub fn system(content: impl Into<String>) -> Self {
        Self {
            role: Role::System,
            content: content.into(),
            parts: Vec::new(),
            tool_calls: None,
            tool_call_id: None,
            tool_batch_after_seq: None,
            reasoning_content: None,
            reasoning_signature: None,
            redacted_thinking: Vec::new(),
        }
    }

    pub fn user(content: impl Into<String>) -> Self {
        Self {
            role: Role::User,
            content: content.into(),
            parts: Vec::new(),
            tool_calls: None,
            tool_call_id: None,
            tool_batch_after_seq: None,
            reasoning_content: None,
            reasoning_signature: None,
            redacted_thinking: Vec::new(),
        }
    }

    /// 用户消息：文本 + Vision parts（Claude Code / Codex 多模态语义）。
    pub fn user_with_media(content: impl Into<String>, media_parts: Vec<ContentPart>) -> Self {
        Self {
            role: Role::User,
            content: content.into(),
            parts: media_parts,
            tool_calls: None,
            tool_call_id: None,
            tool_batch_after_seq: None,
            reasoning_content: None,
            reasoning_signature: None,
            redacted_thinking: Vec::new(),
        }
    }

    pub fn assistant(content: impl Into<String>) -> Self {
        Self {
            role: Role::Assistant,
            // 兜底：剥除泄漏进正文的 DSML 工具调用标记，防止回放污染后续轮次。
            content: crate::strip_dsml_blocks(&content.into()),
            parts: Vec::new(),
            tool_calls: None,
            tool_call_id: None,
            tool_batch_after_seq: None,
            reasoning_content: None,
            reasoning_signature: None,
            redacted_thinking: Vec::new(),
        }
    }

    pub fn assistant_with_tools(content: impl Into<String>, tools: Vec<ToolCallRecord>) -> Self {
        Self {
            role: Role::Assistant,
            // 兜底：同 `assistant` —— DSML 标记不得进入历史回放。
            content: crate::strip_dsml_blocks(&content.into()),
            parts: Vec::new(),
            tool_calls: Some(tools),
            tool_call_id: None,
            tool_batch_after_seq: None,
            reasoning_content: None,
            reasoning_signature: None,
            redacted_thinking: Vec::new(),
        }
    }

    pub fn tool_result(tool_call_id: impl Into<String>, content: impl Into<String>) -> Self {
        Self {
            role: Role::Tool,
            content: content.into(),
            parts: Vec::new(),
            tool_calls: None,
            tool_call_id: Some(tool_call_id.into()),
            tool_batch_after_seq: None,
            reasoning_content: None,
            reasoning_signature: None,
            redacted_thinking: Vec::new(),
        }
    }

    /// 附加推理正文（thinking 模型协议回传用）。空白内容不写入，避免产出空字段。
    pub fn with_reasoning(mut self, reasoning: impl Into<String>) -> Self {
        let text = reasoning.into();
        if !text.trim().is_empty() {
            self.reasoning_content = Some(text);
        }
        self
    }

    /// 附加 Anthropic extended thinking 签名（多轮 `tool_use` 协议回传用）。
    pub fn with_reasoning_signature(mut self, signature: impl Into<String>) -> Self {
        let sig = signature.into();
        if !sig.trim().is_empty() {
            self.reasoning_signature = Some(sig);
        }
        self
    }

    /// 附加 Anthropic `redacted_thinking` 块（多轮 `tool_use` 协议回传用）。
    pub fn with_redacted_thinking(mut self, redacted: Vec<String>) -> Self {
        self.redacted_thinking = redacted.into_iter().filter(|s| !s.is_empty()).collect();
        self
    }

    /// 是否含 Vision 块（用于 compaction 剥离与 fallback 判定）。
    pub fn has_images(&self) -> bool {
        self.parts
            .iter()
            .any(|p| matches!(p, ContentPart::Image { .. }))
    }

    /// 合并 `content` 与 `parts` 供 provider adapter 使用。
    pub fn provider_parts(&self) -> Vec<ContentPart> {
        let mut out = Vec::new();
        if !self.content.is_empty() {
            out.push(ContentPart::Text {
                text: self.content.clone(),
            });
        }
        out.extend(self.parts.iter().cloned());
        if out.is_empty() {
            out.push(ContentPart::Text {
                text: String::new(),
            });
        }
        out
    }

    /// 仅 Image parts（materialize 用）。
    pub fn image_parts(&self) -> impl Iterator<Item = &ContentPart> {
        self.parts
            .iter()
            .filter(|p| matches!(p, ContentPart::Image { .. }))
    }
}

const DANGLING_TOOL_PLACEHOLDER: &str =
    "[Tool did not complete: the run was interrupted or failed before a result was recorded.]";

/// 为未闭合的 assistant `tool_calls` 补占位 `tool` 消息，避免 OpenAI 兼容网关 400。
pub fn repair_dangling_tool_calls(messages: &mut Vec<ChatMessage>) {
    let mut i = 0usize;
    while i < messages.len() {
        let missing = {
            let Some(calls) = messages[i].tool_calls.as_ref().filter(|c| !c.is_empty()) else {
                i += 1;
                continue;
            };
            let mut answered = std::collections::HashSet::new();
            let mut j = i + 1;
            while j < messages.len() {
                match messages[j].role {
                    Role::Tool => {
                        if let Some(id) = messages[j].tool_call_id.as_deref() {
                            answered.insert(id.to_string());
                        }
                        j += 1;
                    }
                    Role::Assistant | Role::User => break,
                    Role::System => j += 1,
                }
            }
            let ids: Vec<String> = calls
                .iter()
                .filter(|c| !answered.contains(&c.id))
                .map(|c| c.id.clone())
                .collect();
            (j, ids)
        };
        let (mut insert_at, missing_ids) = missing;
        for id in missing_ids {
            messages.insert(
                insert_at,
                ChatMessage::tool_result(id, DANGLING_TOOL_PLACEHOLDER),
            );
            insert_at += 1;
        }
        i += 1;
    }
}

/// 请求前配对清洗：让每条 assistant `tool_calls` 后面**紧跟**它每个调用的结果。
///
/// OpenAI 兼容网关把「assistant 带 N 个 `tool_calls` → 紧跟 N 条 `tool` 消息」当硬约束
/// （Anthropic 宽松，所以这类断裂只在兼容网关上炸）。Laji 的工具阶段会往历史里插消息——
/// 媒体回灌的 `user`、审批类串行调用的结果、压缩切点——任何一处把结果挤出「紧邻区」都会
/// 直接 400；更糟的是同一份历史会随 `replace_messages` 落库，之后每轮带上下文重发都原样
/// 被拒（`insufficient tool messages following 'tool_calls'` 与 `role 'tool' must be a
/// response to a preceding 'tool_calls'` 是同一处断裂的正反两面），线程就此永久卡死。
///
/// 幂等，可对每次请求副本直接跑：
/// 1. **归位**：结果被注入消息隔开（迟到）→ 移到所属组结果区末尾；组内同 id 是占位则用
///    真实结果顶替，组内已是真实结果则丢弃重复项（同一次调用至多一个结果）。
/// 2. **降级**：所属 assistant 已不在历史里的孤立结果降级为 `user`（正文与图片保留，
///    不静默丢数据）；`tool_call_id` 一并清空，避免 `role=user` 还带 id 再被拒一次。
/// 3. **补齐**：仍未应答的调用交 [`repair_dangling_tool_calls`] 补占位结果。
pub fn enforce_tool_pairing(messages: &mut Vec<ChatMessage>) {
    use std::collections::HashMap;

    // 组 = 带 `tool_calls` 的 assistant；`run_end` 是它后面**相邻** tool 消息区的结束下标。
    // 同一 id 可能被多组复用（宿主合成 id `host-grep-0` 每轮从 0 重计），所以记**全部**
    // 声明组，取该消息之前最近的一组当 owner —— 只记最后一个，跨组复用时会把前一组的
    // 真实结果误判成后一组的重复项删掉，再由补位逻辑改写成「未完成」。
    let mut owners_of_id: HashMap<String, Vec<usize>> = HashMap::new();
    let mut run_end: HashMap<usize, usize> = HashMap::new();
    for (i, m) in messages.iter().enumerate() {
        let Some(calls) = m.tool_calls.as_ref().filter(|c| !c.is_empty()) else {
            continue;
        };
        for tc in calls {
            owners_of_id.entry(tc.id.clone()).or_default().push(i);
        }
        let mut j = i + 1;
        while j < messages.len() && messages[j].role == Role::Tool {
            j += 1;
        }
        run_end.insert(i, j);
    }
    if run_end.is_empty() && !messages.iter().any(|m| m.role == Role::Tool) {
        return;
    }

    /// 该结果所属的组：声明了同 id、且位置在它之前的最后一组。
    let owner_before = |id: &str, j: usize| -> Option<usize> {
        owners_of_id
            .get(id)?
            .iter()
            .rev()
            .find(|&&owner| owner < j)
            .copied()
    };

    let mut slots: Vec<Option<ChatMessage>> = messages.drain(..).map(Some).collect();
    // 组内已占用的 call id → 下标，用来区分「顶替占位」与「丢弃重复」。
    let mut claimed: HashMap<usize, HashMap<String, usize>> = run_end
        .iter()
        .map(|(&owner, &end)| {
            let mut ids: HashMap<String, usize> = HashMap::new();
            for k in owner + 1..end {
                if let Some(id) = slots[k].as_ref().and_then(|m| m.tool_call_id.clone()) {
                    ids.entry(id).or_insert(k);
                }
            }
            (owner, ids)
        })
        .collect();
    let mut pending: HashMap<usize, Vec<ChatMessage>> = HashMap::new();
    let mut trailing: HashMap<usize, Vec<ChatMessage>> = HashMap::new();

    for j in 0..slots.len() {
        let (is_tool, id, late_is_placeholder) = {
            let Some(m) = slots[j].as_ref() else { continue };
            (
                m.role == Role::Tool,
                m.tool_call_id.clone(),
                is_dangling_placeholder(&m.content),
            )
        };
        if !is_tool {
            continue;
        }
        let prev_group = slots[..j].iter().rposition(|m| {
            m.as_ref()
                .is_some_and(|m| m.tool_calls.as_ref().is_some_and(|c| !c.is_empty()))
        });
        let Some(id) = id else {
            // 无 id 的结果在 wire 层会降级为 `user`；留在结果区里会切开配对，挪到其后。
            if let Some(owner) = prev_group.filter(|owner| j < run_end[owner]) {
                if let Some(m) = slots[j].take() {
                    trailing
                        .entry(owner)
                        .or_default()
                        .push(downgrade_tool_result(m, None));
                }
            }
            continue;
        };
        let Some(owner) = owner_before(&id, j) else {
            if let Some(m) = slots[j].take() {
                slots[j] = Some(downgrade_tool_result(m, Some(&id)));
            }
            continue;
        };
        if j > owner && j < run_end[&owner] {
            continue;
        }
        match claimed.get(&owner).and_then(|ids| ids.get(&id)).copied() {
            Some(holder) => {
                let holder_is_placeholder = slots[holder]
                    .as_ref()
                    .is_some_and(|m| is_dangling_placeholder(&m.content));
                if holder_is_placeholder && !late_is_placeholder {
                    let real = slots[j].take().expect("tool message");
                    if let Some(holder) = slots[holder].as_mut() {
                        holder.content = real.content;
                        holder.parts = real.parts;
                    }
                    continue;
                }
                // 真重复项：正文以组内那条为准，但图片不能跟着被丢掉。
                if let Some(dup_parts) = slots[j]
                    .as_ref()
                    .map(|m| m.parts.clone())
                    .filter(|p| !p.is_empty())
                {
                    if let Some(holder) = slots[holder].as_mut() {
                        if holder.parts.is_empty() {
                            holder.parts = dup_parts;
                        }
                    }
                }
                slots[j] = None;
            }
            None => {
                claimed.entry(owner).or_default().insert(id, j);
                if let Some(m) = slots[j].take() {
                    pending.entry(owner).or_default().push(m);
                }
            }
        }
    }

    // 归位结果插在所属组结果区的末条之后（结果区为空时就是 assistant 之后）。
    let insert_after: HashMap<usize, usize> = run_end.iter().map(|(&o, &e)| (e - 1, o)).collect();
    let mut out: Vec<ChatMessage> = Vec::with_capacity(slots.len());
    for (i, slot) in slots.into_iter().enumerate() {
        if let Some(m) = slot {
            out.push(m);
        }
        if let Some(&owner) = insert_after.get(&i) {
            if let Some(list) = pending.remove(&owner) {
                out.extend(list);
            }
            if let Some(list) = trailing.remove(&owner) {
                out.extend(list);
            }
        }
    }
    *messages = out;
    repair_dangling_tool_calls(messages);
}

/// 占位结果判据：占位正文**以**标记开头（被 head_tail 截断后头部仍在），不能用「包含」
/// —— 真实结果正文里引用到这串（读 `message.rs` 本身、看复验报告、grep 该串、回放日志）
/// 会被误判为占位，随后同 id 的重复项就用它的正文与图片把真实结果顶掉。
fn is_dangling_placeholder(content: &str) -> bool {
    content.trim_start().starts_with("[Tool did not complete")
}

/// 结果失去所属调用（或本就没有 id）时降级为 `user`：正文与图片保留，只清 `tool_call_id`
/// —— `role=user` 再带 id 同样会被严格网关拒绝。
fn downgrade_tool_result(mut m: ChatMessage, id: Option<&str>) -> ChatMessage {
    m.role = Role::User;
    m.tool_call_id = None;
    let prefix = match id {
        Some(id) => format!("[Tool result {id}] "),
        None => "[Tool result without call id] ".to_string(),
    };
    m.content = format!("{prefix}{}", m.content);
    m
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_json_without_parts_deserializes() {
        let raw = r#"{"role":"user","content":"hello"}"#;
        let m: ChatMessage = serde_json::from_str(raw).unwrap();
        assert_eq!(m.content, "hello");
        assert!(m.parts.is_empty());
        assert!(!m.has_images());
    }

    #[test]
    fn provider_parts_merges_text_and_images() {
        let m = ChatMessage::user_with_media(
            "describe",
            vec![ContentPart::Image {
                mime_type: "image/png".into(),
                source: ImageSource::WorkspacePath {
                    path: "a.png".into(),
                },
            }],
        );
        let parts = m.provider_parts();
        assert_eq!(parts.len(), 2);
        assert!(matches!(parts[0], ContentPart::Text { .. }));
        assert!(matches!(parts[1], ContentPart::Image { .. }));
    }

    #[test]
    fn repair_dangling_tool_calls_before_next_user_turn() {
        let mut msgs = vec![
            ChatMessage::assistant_with_tools(
                "calling tools",
                vec![
                    ToolCallRecord {
                        id: "c0".into(),
                        name: "builtin:subagent".into(),
                        arguments_json: "{}".into(),
                    },
                    ToolCallRecord {
                        id: "c1".into(),
                        name: "builtin:async_subagent".into(),
                        arguments_json: "{}".into(),
                    },
                ],
            ),
            ChatMessage::user("retry same prompt"),
        ];
        repair_dangling_tool_calls(&mut msgs);
        assert_eq!(msgs.len(), 4);
        assert_eq!(msgs[1].role, Role::Tool);
        assert_eq!(msgs[1].tool_call_id.as_deref(), Some("c0"));
        assert_eq!(msgs[2].role, Role::Tool);
        assert_eq!(msgs[2].tool_call_id.as_deref(), Some("c1"));
        assert_eq!(msgs[3].role, Role::User);
    }

    fn assistant_calls(ids: &[&str]) -> ChatMessage {
        ChatMessage::assistant_with_tools(
            "",
            ids.iter()
                .map(|id| ToolCallRecord {
                    id: (*id).into(),
                    name: "builtin:read_file".into(),
                    arguments_json: "{}".into(),
                })
                .collect(),
        )
    }

    fn roles(msgs: &[ChatMessage]) -> Vec<Role> {
        msgs.iter().map(|m| m.role.clone()).collect()
    }

    /// 生产现场（`laji/state.db` run `54140b5e`）：一轮里两个 tool call，媒体回灌的
    /// `user` 消息插在中间，后一个结果落在它之后 —— 网关报 insufficient tool messages。
    #[test]
    fn pairing_moves_late_result_back_into_its_group() {
        let mut msgs = vec![
            ChatMessage::user("task"),
            assistant_calls(&["c0", "c1"]),
            ChatMessage::tool_result("c0", "read image"),
            ChatMessage::user("(Images attached from tool results)"),
            ChatMessage::tool_result("c1", "patched file"),
        ];
        enforce_tool_pairing(&mut msgs);
        assert_eq!(
            roles(&msgs),
            vec![
                Role::User,
                Role::Assistant,
                Role::Tool,
                Role::Tool,
                Role::User
            ]
        );
        assert_eq!(msgs[3].tool_call_id.as_deref(), Some("c1"));
        assert_eq!(msgs[3].content, "patched file");
    }

    /// 续跑补过占位后真实结果才到（同一现场的第二次 400）：真实内容顶替占位，重复项丢弃。
    #[test]
    fn pairing_keeps_real_result_over_placeholder() {
        let mut msgs = vec![
            assistant_calls(&["c0", "c1"]),
            ChatMessage::tool_result("c0", "read image"),
            ChatMessage::tool_result("c1", DANGLING_TOOL_PLACEHOLDER),
            ChatMessage::user("(Images attached from tool results)"),
            ChatMessage::tool_result("c1", "patched file"),
        ];
        enforce_tool_pairing(&mut msgs);
        assert_eq!(
            roles(&msgs),
            vec![Role::Assistant, Role::Tool, Role::Tool, Role::User]
        );
        assert_eq!(msgs[2].content, "patched file");
    }

    /// 压缩切点把 assistant 整个切进摘要：剩下的孤立结果降级为 `user`，正文不丢。
    #[test]
    fn pairing_downgrades_orphan_result() {
        let mut msgs = vec![
            ChatMessage::user("task"),
            ChatMessage::assistant("done"),
            ChatMessage::tool_result("gone", "late output"),
        ];
        enforce_tool_pairing(&mut msgs);
        assert_eq!(msgs[2].role, Role::User);
        assert_eq!(msgs[2].tool_call_id, None);
        assert!(msgs[2].content.contains("late output"));
    }

    /// 无 id 的历史结果（旧数据）落在结果区里会切开配对，挪到结果之后。
    #[test]
    fn pairing_moves_idless_result_after_its_group() {
        let mut legacy = ChatMessage::tool_result("c0", "legacy output");
        legacy.tool_call_id = None;
        let mut msgs = vec![
            assistant_calls(&["c0"]),
            legacy,
            ChatMessage::tool_result("c0", "fresh"),
        ];
        enforce_tool_pairing(&mut msgs);
        assert_eq!(roles(&msgs), vec![Role::Assistant, Role::Tool, Role::User]);
        assert_eq!(msgs[1].content, "fresh");
        assert!(msgs[2].content.contains("legacy output"));
    }

    #[test]
    fn pairing_fills_unanswered_calls_and_is_idempotent() {
        let mut msgs = vec![
            assistant_calls(&["c0", "c1"]),
            ChatMessage::user("next turn"),
        ];
        enforce_tool_pairing(&mut msgs);
        assert_eq!(
            roles(&msgs),
            vec![Role::Assistant, Role::Tool, Role::Tool, Role::User]
        );
        assert_eq!(msgs[1].tool_call_id.as_deref(), Some("c0"));
        assert_eq!(msgs[2].tool_call_id.as_deref(), Some("c1"));
        let once = serde_json::to_string(&msgs).unwrap();
        enforce_tool_pairing(&mut msgs);
        assert_eq!(serde_json::to_string(&msgs).unwrap(), once);
    }

    /// 同一 call id 被两组复用（宿主合成 id `host-grep-0` 每轮从 0 重计）：前一组自己的结果
    /// 必须原地保留，不能被当成后一组的重复项删成「未完成」占位。
    #[test]
    fn pairing_keeps_result_when_call_id_is_reused_across_groups() {
        let mut msgs = vec![
            assistant_calls(&["host-grep-0"]),
            ChatMessage::tool_result("host-grep-0", "first group output"),
            ChatMessage::user("next"),
            assistant_calls(&["host-grep-0"]),
            ChatMessage::tool_result("host-grep-0", "second group output"),
        ];
        enforce_tool_pairing(&mut msgs);
        assert_eq!(
            roles(&msgs),
            vec![
                Role::Assistant,
                Role::Tool,
                Role::User,
                Role::Assistant,
                Role::Tool
            ]
        );
        assert_eq!(msgs[1].content, "first group output");
        assert_eq!(msgs[4].content, "second group output");
        assert!(!msgs.iter().any(|m| m.content.contains("did not complete")));
    }

    /// 真实结果正文里引用到占位串时不得被误判为占位（否则同 id 的重复项会顶掉它的正文/图片）。
    #[test]
    fn pairing_does_not_treat_quoted_placeholder_text_as_placeholder() {
        let mut real = ChatMessage::tool_result(
            "c0",
            "183|[Tool did not complete: the run was interrupted or failed before a result was recorded.]",
        );
        real.parts.push(ContentPart::Image {
            mime_type: "image/png".into(),
            source: ImageSource::WorkspacePath {
                path: "a.png".into(),
            },
        });
        let mut msgs = vec![
            assistant_calls(&["c0"]),
            real,
            ChatMessage::user("(Images attached from tool results)"),
            ChatMessage::tool_result("c0", "later duplicate"),
        ];
        enforce_tool_pairing(&mut msgs);
        assert_eq!(msgs[1].content.starts_with("183|"), true);
        assert_eq!(msgs[1].parts.len(), 1);
    }

    /// 重复项被丢弃时，它带的图片要转移到组内那条结果上，不能静默丢图。
    #[test]
    fn pairing_keeps_images_of_a_dropped_duplicate() {
        let mut dup = ChatMessage::tool_result("c0", "same result");
        dup.parts.push(ContentPart::Image {
            mime_type: "image/png".into(),
            source: ImageSource::WorkspacePath {
                path: "a.png".into(),
            },
        });
        let mut msgs = vec![
            assistant_calls(&["c0"]),
            ChatMessage::tool_result("c0", "same result"),
            ChatMessage::user("(Images attached from tool results)"),
            dup,
        ];
        enforce_tool_pairing(&mut msgs);
        assert_eq!(roles(&msgs), vec![Role::Assistant, Role::Tool, Role::User]);
        assert_eq!(msgs[1].parts.len(), 1);
    }
}
