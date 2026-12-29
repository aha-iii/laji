//! CompactionPipeline：确定性 pre-stages + cache-aware LLM 摘要。

use laji_context::{estimate_messages_tokens, is_dynamic_context_message, is_recitation_message};
use laji_core::{
    ChatMessage, ModelChunk, ModelClient, ModelConfig, Role, TokenUsage, ToolDefinition,
};
use tracing::{info, warn};

use super::caveman::caveman_assistant_text;
use super::extractive::{extractive_tool_results, task_intent_from_messages};
use super::media_strip;
use super::pruner::{content_hash, prune_tool_results, PrunedToolRecord};
use super::stale_read::{self, collapse_stale_reads, Plan};
use super::summary_validate::validate_and_enhance_summary;
use super::{CompactionConfig, CompactionOutcome, CHARS_PER_TOKEN, SUMMARY_MARKER};

const FALLBACK_ITEM_CHARS: usize = 240;

/// 降级清单的**总长**上限。
///
/// 逐项 240 字符只管单项：460 项的清单会把被折叠掉的中间段整段搬回上下文（本机实测
/// 一条 82,635 字符）。那个体积下折叠是净亏——与 LLM 侧的 `summary_max_tokens` 对应。
const FALLBACK_TOTAL_BYTES: usize = 8_000;

/// 降级清单里**旧摘要**的单项预算。
///
/// 旧摘要已是被压缩过的正文，按 `FALLBACK_ITEM_CHARS`（240）砍等于把整段历史砍没；
/// 给它头尾保留的大预算，降级链才是「吸收」而不是「丢弃」。
const FALLBACK_ABSORBED_SUMMARY_CHARS: usize = 4_000;
const TOOL_ARGS_CHARS: usize = 400;

/// 压缩摘要的指令：**五段**固定结构。
///
/// 为什么必须有 `## Decisions and reasons`：四段版只有「做了什么 / 发现了什么 / 改了哪些文件 /
/// 还剩什么」，长会话里「**当时为什么这么定、排除了哪些方案**」会被压缩丢掉；而后续轮次
/// 最贵的那类错误恰好是「不知道之前已经否决过什么」而重走。该段要求同时记下**选择**与
/// **被明确否决的选项**。
///
/// 改动本指令等于改动压缩产物形状：`docs/ARCHITECTURE.md` 的数据流章节同步维护。
/// 解析方直接按 `## ` 标题分段（见 `crates/laji-runtime/src/compaction/mod.rs`），
/// 因此新增一段不会让旧摘要失效。
const COMPACTION_DIRECTIVE: &str = "Summarize the conversation transcript above into exactly these \
five sections using terse bullet points:\n\
## Completed\n(what was done and verified)\n\
## Key findings\n(facts learned: paths, symbols, behaviours, constraints)\n\
## Decisions and reasons\n(choices made and why; options explicitly rejected; constraints that forced them)\n\
## Files opened and changes made\n(paths; for edits say what changed)\n\
## Open items\n(what remains, failures, pending approvals)\n\
Keep exact identifiers and paths. Do not invent anything not in the transcript. If the transcript contains a prior session \
summary, absorb it into these sections instead of repeating it. No preamble.";

/// Pre-compact 阶段产出（供 ContextBreakdown.recent_actions）。
#[derive(Debug, Clone, Default)]
pub struct PreCompactReport {
    pub pruned_chars: u32,
    pub extractive_chars: u32,
    pub collapsed_reads: u32,
    pub caveman_chars: u32,
    pub pruned_tools: Vec<PrunedToolRecord>,
    /// 图片降级统计：完全剥离 / 降采样保留 / 因不可恢复而保留原图。
    pub stripped_images: u32,
    pub downsampled_images: u32,
    pub kept_images: u32,
    /// 仍可回看的图片路径，供 UI「重新贴回」。
    pub omitted_image_paths: Vec<String>,
    pub actions: Vec<String>,
}

impl PreCompactReport {
    pub(crate) fn changed(&self) -> bool {
        self.pruned_chars > 0
            || self.extractive_chars > 0
            || self.collapsed_reads > 0
            || self.caveman_chars > 0
            || self.stripped_images > 0
            || self.downsampled_images > 0
    }
}

pub struct CompactionPipeline<'a> {
    cfg: &'a CompactionConfig,
    /// 清闸注册表；`None` = 退回内置 prune（兼容单测与不关心闸门的调用方）。
    gates: Option<&'a laji_core::GateRegistry>,
    /// 图片降级需要落资产/读 caption；缺省时 inline 图宁可保留也不删。
    workspace: Option<std::path::PathBuf>,
}

impl<'a> CompactionPipeline<'a> {
    /// 补上 workspace：图片降级（T1 降采样 / T2-T3 落资产 + caption）的前提。
    pub fn with_workspace(mut self, workspace: impl Into<std::path::PathBuf>) -> Self {
        self.workspace = Some(workspace.into());
        self
    }
}

impl<'a> CompactionPipeline<'a> {
    pub fn new(cfg: &'a CompactionConfig) -> Self {
        Self {
            cfg,
            gates: None,
            workspace: None,
        }
    }

    /// 带清闸注册表构造：`tool_result` 的淘汰改由注册表中的 [`laji_core::ClearGate`] 执行。
    ///
    /// 这样「清」这条通道只有**一个**实现（注册表里那个），可以单独启停、替换或加插件，
    /// 而不是散落在压缩管道的分支里。
    pub fn with_gates(cfg: &'a CompactionConfig, gates: &'a laji_core::GateRegistry) -> Self {
        Self {
            cfg,
            gates: Some(gates),
            workspace: None,
        }
    }

    /// 注册表里是否有清闸接管；没有则退回内置逻辑。
    fn active_clear_gates(&self) -> Option<&'a laji_core::GateRegistry> {
        self.gates.filter(|g| g.has_clear_gates())
    }

    /// `tool_compress` 控制工具结果的抽取、剪枝和折叠，以及同批的历史正文缩写。
    pub fn pre_compact(
        &self,
        messages: &mut Vec<ChatMessage>,
        tool_compress: bool,
    ) -> PreCompactReport {
        let mut report = PreCompactReport {
            pruned_tools: Vec::new(),
            ..PreCompactReport::default()
        };
        if tool_compress && self.cfg.extractive_tool_output_enabled {
            let intent = task_intent_from_messages(messages);
            report.extractive_chars = extractive_tool_results(
                messages,
                &intent,
                self.cfg.extractive_tool_output_trigger_chars,
                self.cfg.prune_tool_result_chars,
                self.cfg.keep_recent_turns,
            );
            if report.extractive_chars > 0 {
                report
                    .actions
                    .push(format!("extractive:{}chars", report.extractive_chars));
            }
        }
        if tool_compress && self.cfg.prune_before_compact {
            let max_chars = self.cfg.prune_tool_result_chars;
            let (saved, records) = match self.active_clear_gates() {
                Some(gates) => {
                    // 「清」通道接管：丢内容、保调用记录，原文可恢复（进 `pruned_tool_blobs`）。
                    let ctx = laji_core::ClearContext {
                        run_id: "",
                        keep_recent_turns: self.cfg.keep_recent_turns,
                        max_result_chars: max_chars,
                        budget_chars: 0,
                    };
                    let outcome = gates.apply_clear(messages, &ctx);
                    let saved = outcome.saved_chars() as u32;
                    let records = outcome
                        .records
                        .into_iter()
                        .map(|r| PrunedToolRecord {
                            original_hash: r
                                .original
                                .as_deref()
                                .map(content_hash)
                                .unwrap_or_default(),
                            call_id: r.anchor,
                            chars_before: r.chars_before as u32,
                            chars_after: r.chars_after as u32,
                            original_content: r.original,
                        })
                        .collect();
                    (saved, records)
                }
                None => prune_tool_results(messages, max_chars, self.cfg.keep_recent_turns),
            };
            report.pruned_chars = saved;
            report.pruned_tools = records;
            if report.pruned_chars > 0 {
                report
                    .actions
                    .push(format!("pruned:{}chars", report.pruned_chars));
            }
        }
        // 图片分级降级：T1 降采样 → T2 caption+path → T3 path。任何一档都可回看，
        // 不再出现「删掉之后只剩一句 stripped」的死胡同。
        if tool_compress {
            self.compact_images(messages, &mut report);
        }
        if tool_compress && self.cfg.collapse_stale_reads {
            if let Some(p) = stale_read::plan::plan(messages, self.cfg.keep_recent_turns) {
                report.collapsed_reads = collapse_stale_reads(messages, &p);
                if report.collapsed_reads > 0 {
                    report
                        .actions
                        .push(format!("collapsed:{}reads", report.collapsed_reads));
                }
                if self.cfg.caveman_enabled {
                    report.caveman_chars = caveman_assistant_text(messages, &p);
                    if report.caveman_chars > 0 {
                        report
                            .actions
                            .push(format!("caveman:{}chars", report.caveman_chars));
                    }
                }
            }
        }
        report
    }

    fn compact_images(&self, messages: &mut [ChatMessage], report: &mut PreCompactReport) {
        let strip_report = media_strip::strip_image_parts(
            messages,
            &media_strip::StripOptions {
                workspace: self.workspace.as_deref(),
                keep_recent_turns: self.cfg.keep_recent_turns,
                downsample: media_strip::DownsampleCfg {
                    max_edge: self.cfg.media_downsample_max_edge,
                    jpeg_quality: self.cfg.media_downsample_jpeg_quality,
                },
            },
        );
        report.stripped_images = strip_report.stripped;
        report.downsampled_images = strip_report.downsampled;
        report.kept_images = strip_report.kept;
        report.omitted_image_paths = strip_report.omitted_paths.clone();
        if strip_report.downsampled > 0 {
            report
                .actions
                .push(format!("downsampled_images:{}", strip_report.downsampled));
        }
        if strip_report.stripped > 0 {
            report
                .actions
                .push(format!("stripped_images:{}", strip_report.stripped));
        }
        if strip_report.kept > 0 {
            report
                .actions
                .push(format!("kept_images:{}", strip_report.kept));
        }
    }

    pub fn resolve_plan(&self, messages: &[ChatMessage], force_overflow: bool) -> Option<Plan> {
        let keep = self.cfg.effective_keep_recent(force_overflow);
        match stale_read::plan::plan(messages, keep) {
            Some(p) => Some(p),
            None if force_overflow && self.cfg.compact_overflow_aggressive => {
                stale_read::plan::plan(messages, 1)
            }
            None => None,
        }
    }

    /// 仅 LLM/机械摘要并应用 plan（假定 pre_compact 已完成）。
    pub async fn summarize_and_apply(
        &self,
        model: &dyn ModelClient,
        model_cfg: &ModelConfig,
        tools: &[ToolDefinition],
        messages: &mut Vec<ChatMessage>,
        plan: &Plan,
        pre: &PreCompactReport,
        messages_before_json: &str,
    ) -> Option<CompactionOutcome> {
        let before_tokens = estimate_messages_tokens(messages);
        let messages_before = messages.len() as u32;
        let original_task = messages[plan.task_user].content.clone();
        let middle = messages[plan.task_user + 1..plan.cut].to_vec();
        let replaced_middle_json =
            serde_json::to_string(&middle).unwrap_or_else(|_| "[]".to_string());
        let transcript = render_transcript(&middle, self.cfg.tool_output_max_chars);
        let prefix: Vec<ChatMessage> = messages[..plan.cut].to_vec();
        let compaction_id = deterministic_compaction_id(messages, plan);

        let (summary, by_model, usage) = match laji_core::ports::model_log::MODEL_CALL_KIND.scope(
            "compaction",
            summarize_cache_aware(
                model,
                model_cfg,
                self.cfg.summary_max_tokens,
                &prefix,
                &original_task,
                &transcript,
                tools,
            ),
        )
        .await
        {
            Ok((s, usage)) if !s.trim().is_empty() => {
                if self.cfg.summary_validate_paths {
                    match validate_and_enhance_summary(&s, &transcript, &original_task) {
                        Ok(validated) => (validated, true, usage),
                        Err(reason) => {
                            warn!(%reason, "compaction: summary validation failed; using mechanical fallback");
                            (mechanical_summary(&middle), false, usage)
                        }
                    }
                } else {
                    (s, true, usage)
                }
            }
            Ok((_, usage)) => {
                warn!("compaction: model returned empty summary; using mechanical fallback");
                (mechanical_summary(&middle), false, usage)
            }
            Err(e) => {
                warn!(error = %e, "compaction: summary model call failed; using mechanical fallback");
                (mechanical_summary(&middle), false, None)
            }
        };

        // INV-1：折叠**不划算就不落盘**。判据用应用后的真实估算——摘要长度由模型输出
        // 决定，事前只能猜（`summary_max_tokens` 是上限，不是预言）。判不划算就回滚，
        // 只留 `pre_compact` 的确定性收益；调用方会把这段锚点记下来，不再每轮重试。
        let snapshot = messages.clone();
        // 被折叠的原文落一份可读副本：`compaction_archives` 表里也有，但模型碰不到
        // SQLite —— 落成文件后 `read_file` 就能翻回去，这才叫「可恢复」。
        let span_rel = self
            .workspace
            .as_ref()
            .and_then(|ws| write_compaction_span(ws, &compaction_id, messages_before_json));
        apply_compaction_plan(
            messages,
            plan,
            &original_task,
            summary.clone(),
            &compaction_id,
            span_rel.as_deref(),
            &pre.omitted_image_paths,
        );
        let after_tokens = estimate_messages_tokens(messages);
        if after_tokens >= before_tokens {
            *messages = snapshot;
            // 折叠回滚了 → 没有任何指针指向这份副本，删掉，免得 `.laji/compaction/`
            // 堆一堆没人引用的历史快照（拒绝记忆通常能挡住重试，但不能全靠它）。
            if let (Some(ws), Some(rel)) = (self.workspace.as_ref(), span_rel.as_deref()) {
                let _ =
                    std::fs::remove_file(ws.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR)));
            }
            warn!(
                before = before_tokens,
                after = after_tokens,
                by_model,
                compaction_id = %compaction_id,
                "compaction: fold did not pay off; history left unchanged"
            );
            return None;
        }

        let outcome = CompactionOutcome {
            before_tokens,
            after_tokens,
            messages_before,
            messages_after: messages.len() as u32,
            summarized_by_model: by_model,
            usage,
            pruned_chars: pre.pruned_chars,
            collapsed_reads: pre.collapsed_reads,
            stripped_images: pre.stripped_images,
            downsampled_images: pre.downsampled_images,
            omitted_image_paths: pre.omitted_image_paths.clone(),
            cache_aware_summary: by_model,
            compaction_id,
            pruned_tools: pre.pruned_tools.clone(),
            archive: Some(super::CompactionArchiveSnapshot {
                messages_before_json: messages_before_json.to_string(),
                replaced_middle_json,
                summary_text: summary,
            }),
        };
        info!(
            before = outcome.before_tokens,
            after = outcome.after_tokens,
            pruned_chars = pre.pruned_chars,
            extractive_chars = pre.extractive_chars,
            collapsed_reads = pre.collapsed_reads,
            caveman_chars = pre.caveman_chars,
            by_model,
            "conversation compacted"
        );
        Some(outcome)
    }

    pub async fn compact(
        &self,
        model: &dyn ModelClient,
        model_cfg: &ModelConfig,
        tools: &[ToolDefinition],
        messages: &mut Vec<ChatMessage>,
        force_overflow: bool,
    ) -> Option<CompactionOutcome> {
        let messages_before_json =
            serde_json::to_string(&*messages).unwrap_or_else(|_| "[]".to_string());
        let pre = self.pre_compact(messages, true);
        let plan = self.resolve_plan(messages, force_overflow)?;
        self.summarize_and_apply(
            model,
            model_cfg,
            tools,
            messages,
            &plan,
            &pre,
            &messages_before_json,
        )
        .await
    }

    pub fn compact_mechanical(&self, messages: &mut Vec<ChatMessage>) -> bool {
        let pre = self.pre_compact(messages, true);
        let plan = match stale_read::plan::plan(messages, self.cfg.keep_recent_turns) {
            Some(p) => p,
            None => return false,
        };
        let original_task = messages[plan.task_user].content.clone();
        let middle = messages[plan.task_user + 1..plan.cut].to_vec();
        let summary = mechanical_summary(&middle);
        let compaction_id = deterministic_compaction_id(messages, &plan);
        // 机械压缩（模型不可用时的兜底）同样会丢正文，同样要留一份可读副本。
        let span_rel = self.workspace.as_ref().and_then(|ws| {
            let json = serde_json::to_string(&middle).unwrap_or_else(|_| "[]".to_string());
            write_compaction_span(ws, &compaction_id, &json)
        });
        apply_compaction_plan(
            messages,
            &plan,
            &original_task,
            summary,
            &compaction_id,
            span_rel.as_deref(),
            &pre.omitted_image_paths,
        );
        true
    }

    pub fn truncate_stale_tool_outputs(&self, messages: &mut Vec<ChatMessage>) -> bool {
        let cut = match stale_read::plan::plan(messages, self.cfg.keep_recent_turns) {
            Some(p) => p.cut,
            None => messages.len(),
        };
        let max = self.cfg.tool_output_max_chars;
        let mut changed = false;
        if self.cfg.extractive_tool_output_enabled {
            let intent = task_intent_from_messages(messages);
            let saved = extractive_tool_results(
                messages,
                &intent,
                self.cfg.extractive_tool_output_trigger_chars,
                max,
                self.cfg.keep_recent_turns,
            );
            changed |= saved > 0;
        }
        for m in messages.iter_mut().take(cut) {
            if m.role == Role::Tool && m.content.chars().count() > max {
                m.content = head_tail(&m.content, max);
                changed = true;
            }
        }
        changed
    }
}

/// 折叠**锚点**的稳定身份：`plan.task_user` 指向的那条 user 消息（内容指纹）。
///
/// 为什么不直接拿 `deterministic_compaction_id` 当拒绝记忆的 key：它把 `messages.len()`
/// 一起入哈希，历史每轮都在长 → id 每轮都变 → 拒绝记不住 → 每轮重试一次摘要调用。
/// 锚点的**正文**在同一段对话里不变（新提问才会变，而那本来就该重试）。
/// P2 会把这个身份持久化（设计 §3.2）；这里是它在内存里的最小替代。
pub(crate) fn fold_anchor_id(messages: &[ChatMessage], plan: &Plan) -> String {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};

    let mut h = DefaultHasher::new();
    if let Some(anchor) = messages.get(plan.task_user) {
        format!("{:?}", anchor.role).hash(&mut h);
        anchor.content.hash(&mut h);
    }
    format!("{:016x}", h.finish())
}

/// 被折叠的那一段的规模（估算 token）；拒绝记忆用它判断「窗口长大到值不值得再试」。
pub(crate) fn folded_span_tokens(messages: &[ChatMessage], plan: &Plan) -> u32 {
    let end = plan.cut.min(messages.len());
    let start = (plan.task_user + 1).min(end);
    estimate_messages_tokens(&messages[start..end])
}

/// 由压缩前消息形态推导 ID，保证同一会话态 replay digest 稳定（非密码学用途）。
fn deterministic_compaction_id(messages: &[ChatMessage], plan: &Plan) -> String {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};

    let mut h = DefaultHasher::new();
    messages.len().hash(&mut h);
    plan.task_user.hash(&mut h);
    plan.cut.hash(&mut h);
    for m in messages.iter().take(plan.cut.min(messages.len())) {
        format!("{:?}", m.role).hash(&mut h);
        m.content.len().hash(&mut h);
        if let Some(tcs) = &m.tool_calls {
            for tc in tcs {
                tc.id.hash(&mut h);
                tc.name.hash(&mut h);
            }
        }
        if let Some(id) = &m.tool_call_id {
            id.hash(&mut h);
        }
    }
    format!("{:016x}", h.finish())
}

fn apply_compaction_plan(
    messages: &mut Vec<ChatMessage>,
    plan: &Plan,
    original_task: &str,
    summary: String,
    compaction_id: &str,
    span_rel: Option<&str>,
    image_paths: &[String],
) {
    // 任务态是**确定性**快照：从 tool call 参数里直接读，不让摘要模型转述。
    // 摘要可以「忘了」某个未完成 todo，快照不会——这正是 Cline 那种 continuation
    // prompt 强的地方：压缩后模型必须知道「现在做到哪、还剩什么」。
    let state = task_state_block(messages)
        .map(|b| format!("\n\n{b}"))
        .unwrap_or_default();
    // 折叠段里的图在 pre 阶段已经落成资产，但**那段正文整个被摘要替换**，占位行跟着消失。
    // 不把这些路径写进摘要，模型就再也不知道图存在过——「怎么老压缩我的图片」的另一半。
    let images = image_path_block(image_paths);
    let span = span_rel
        .map(|p| {
            format!(
                "\n\n## Compacted span (full earlier text)\n\n`{p}` — call `builtin:read_file` on it when exact earlier wording, numbers, or a rejected option matters. The summary above is lossy; that file is not.\n"
            )
        })
        .unwrap_or_default();
    let summary_msg = ChatMessage::user(format!(
        "{SUMMARY_MARKER} compaction_id={compaction_id}\n\
         Earlier turns of this session were compacted to save context. \
         Treat the following as ground truth for what already happened; do not redo completed work.\n\n\
         ## Original task\n{original_task}\n\n{summary}{state}{images}{span}"
    ));
    let context = messages[plan.task_user + 1..plan.cut]
        .iter()
        .find(|m| m.role == Role::User && is_dynamic_context_message(&m.content))
        .cloned();
    let tail: Vec<ChatMessage> = messages.drain(plan.cut..).collect();
    // 保留锚点那条 user（原始任务）本身。它一旦被删，下一轮 `plan()` 只能重新扫描出别的
    // 锚点，折叠窗口随之塌成贴着保留区的 2–5 条（实测 `taskUser=184 cut=188`）。留住它：
    // ① 左沿固定在原任务上，不再每轮重算；② 上一条摘要会落进新的折叠段里被吸收，
    // 一次折叠只留一条摘要（INV-2 的形状前提）。
    messages.truncate(plan.task_user + 1);
    messages.push(summary_msg);
    // The current Run's envelope can be inside the fold span. Keep it verbatim.
    messages.extend(context);
    messages.extend(tail);
    // 切点可能落在「assistant tool_calls ↔ 结果」中间，切完会留下孤立结果或缺结果；
    // 压缩产物同样要满足网关的相邻约束，否则下一次请求就 400。
    laji_core::enforce_tool_pairing(messages);
}

/// 摘要里的「图还在盘上」清单。
///
/// 上限 12 条：一份几十张截图的会话把全部路径搬回上下文，等于把省下来的份额又还回去。
fn image_path_block(paths: &[String]) -> String {
    if paths.is_empty() {
        return String::new();
    }
    let shown: Vec<String> = paths.iter().take(12).map(|p| format!("- `{p}`")).collect();
    let more = if paths.len() > shown.len() {
        format!("\n- (+{} more)", paths.len() - shown.len())
    } else {
        String::new()
    };
    format!(
        "\n\n## Images no longer inline (the files are still on disk)\n\n{}{more}\n\
         Call `builtin:read_file` on one of these paths when visual detail matters. \
         They were part of this session — do not tell the user you never saw them.\n",
        shown.join("\n")
    )
}

/// 把被折叠的原文写成 workspace 内的可读副本，返回相对路径。
///
/// 上限 8 MiB：超过就放弃（宁可没有指针，也不要写一个读不动的巨文件把磁盘塞爆）。
/// 路径按 `compaction_id` 命名，天然幂等——同一段折叠重复执行不会产生副本。
fn write_compaction_span(
    workspace: &std::path::Path,
    compaction_id: &str,
    messages_before_json: &str,
) -> Option<String> {
    const MAX_SPAN_BYTES: usize = 8 * 1024 * 1024;
    if messages_before_json.len() > MAX_SPAN_BYTES {
        return None;
    }
    let rel = format!(".laji/compaction/{compaction_id}.json");
    let abs = workspace.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
    if abs.exists() {
        return Some(rel);
    }
    if let Some(parent) = abs.parent() {
        std::fs::create_dir_all(parent).ok()?;
    }
    std::fs::write(&abs, messages_before_json).ok()?;
    Some(rel)
}

/// 压缩后必须保留的**确定性**任务态：未完成 todo + 已改文件。
///
/// 为什么不让摘要模型写：模型会漏、会美化、会把 `pending` 说成「已完成」。这两类信息
/// 影响下一步动作，必须从 tool call 参数直接读出来，与摘要并列写进上下文。
///
/// 为什么扫**整段历史**而不是只扫被折叠的那一段：最新的 `update_todos` 常常就落在
/// 近端保留窗口里。那时若只看折叠段，块里会是一条**过期**清单（实测：块说「3 open」，
/// 而下面几行的保留区里明明写着 2 done）——块自称 ground truth 却和正文打架，比没有块
/// 更糟。任务态描述的是「此刻」，就该看此刻能看到的一切。
fn task_state_block(messages: &[ChatMessage]) -> Option<String> {
    let mut todos: Option<Vec<(String, String)>> = None;
    let mut files: Vec<String> = Vec::new();
    for m in messages {
        let Some(calls) = &m.tool_calls else {
            continue;
        };
        for c in calls {
            match c.name.as_str() {
                "builtin:update_todos" => {
                    if let Some(list) = parse_todos(&c.arguments_json) {
                        todos = Some(list);
                    }
                }
                "builtin:write_file"
                | "builtin:edit_files"
                | "builtin:apply_patch"
                | "builtin:delete_file"
                | "builtin:rename_file" => {
                    for p in paths_in_args(&c.arguments_json) {
                        if !files.contains(&p) {
                            files.push(p);
                        }
                    }
                }
                _ => {}
            }
        }
    }

    let mut out = String::from("## Task state (deterministic snapshot, not model-written)\n");
    let mut wrote = false;
    if let Some(list) = &todos {
        let open: Vec<&(String, String)> = list
            .iter()
            .filter(|(st, _)| st != "completed" && st != "cancelled")
            .collect();
        let done = list.len() - open.len();
        if list.is_empty() {
            out.push_str("- Todos: none recorded.\n");
        } else {
            wrote = true;
            out.push_str(&format!(
                "- Todos: {} open / {} total ({done} done) — ",
                open.len(),
                list.len()
            ));
            let shown: Vec<String> = open
                .iter()
                .take(8)
                .map(|(st, content)| {
                    let mark = if st == "in_progress" { "▶" } else { "·" };
                    format!("{mark} {content}")
                })
                .collect();
            if shown.is_empty() {
                out.push_str("all steps finished");
            } else {
                out.push_str(&shown.join(" ; "));
                if open.len() > shown.len() {
                    out.push_str(&format!(" (+{} more)", open.len() - shown.len()));
                }
            }
            out.push('\n');
        }
    }
    if !files.is_empty() {
        wrote = true;
        let shown: Vec<&str> = files.iter().take(12).map(String::as_str).collect();
        out.push_str(&format!(
            "- Files already modified in this session: {}{}\n",
            shown.join(", "),
            if files.len() > shown.len() {
                format!(" (+{} more)", files.len() - shown.len())
            } else {
                String::new()
            }
        ));
    }
    out.push_str("- Continue from this state. Do not re-do finished items; do not invent todos that are not listed.\n");
    wrote.then_some(out)
}

fn parse_todos(args_json: &str) -> Option<Vec<(String, String)>> {
    let v: serde_json::Value = serde_json::from_str(args_json).ok()?;
    let arr = v.get("todos")?.as_array()?;
    Some(
        arr.iter()
            .filter_map(|t| {
                let content = t.get("content")?.as_str()?.to_string();
                let status = t
                    .get("status")
                    .and_then(|s| s.as_str())
                    .unwrap_or("pending")
                    .to_string();
                Some((status, content))
            })
            .collect(),
    )
}

/// 从写类工具参数里抠出被改的路径（只认明确的 key，避免把正文当路径）。
fn paths_in_args(args_json: &str) -> Vec<String> {
    fn push(v: &serde_json::Value, out: &mut Vec<String>) {
        match v {
            serde_json::Value::String(s) if !s.is_empty() && !s.contains('\n') => {
                out.push(s.clone())
            }
            _ => {}
        }
    }
    let Ok(v) = serde_json::from_str::<serde_json::Value>(args_json) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for key in [
        "path",
        "file_path",
        "target_path",
        "source_path",
        "new_path",
    ] {
        if let Some(val) = v.get(key) {
            push(val, &mut out);
        }
    }
    for key in ["paths", "files"] {
        if let Some(arr) = v.get(key).and_then(|x| x.as_array()) {
            for item in arr {
                match item {
                    serde_json::Value::String(s) => out.push(s.clone()),
                    serde_json::Value::Object(_) => {
                        if let Some(p) = item.get("path") {
                            push(p, &mut out);
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    out
}

async fn summarize_cache_aware(
    model: &dyn ModelClient,
    model_cfg: &ModelConfig,
    max_tokens: u32,
    prefix_messages: &[ChatMessage],
    original_task: &str,
    transcript: &str,
    tools: &[ToolDefinition],
) -> laji_core::AgentResult<(String, Option<TokenUsage>)> {
    use futures::StreamExt;
    let mut cfg = model_cfg.clone();
    if max_tokens > 0 {
        cfg.max_output_tokens = max_tokens;
    }
    cfg.temperature = Some(0.0);
    let mut req = prefix_messages.to_vec();
    // `prefix_messages` 已包含完整的待压缩对话历史时，不再把整段 transcript 再拼一遍
    // （避免输入 token 翻倍并破坏前缀缓存收益）；仅在无对话前缀（≤ 1 条）时附带 transcript。
    let directive = if prefix_messages.len() > 1 {
        format!(
            "{COMPACTION_DIRECTIVE}\n\nOriginal task:\n{original_task}\n\nCompress the conversation above into the structured summary."
        )
    } else {
        format!(
            "{COMPACTION_DIRECTIVE}\n\nOriginal task:\n{original_task}\n\nTranscript to compress:\n{transcript}"
        )
    };
    req.push(ChatMessage::user(directive));
    let mut stream = model.chat_stream(&req, tools, &cfg).await?;
    let mut out = String::new();
    let mut usage = None;
    while let Some(chunk) = stream.next().await {
        match chunk? {
            ModelChunk::TextDelta(t) => out.push_str(&t),
            ModelChunk::Done { usage: u } => usage = Some(u),
            _ => {}
        }
    }
    Ok((out, usage))
}

fn render_transcript(middle: &[ChatMessage], tool_output_max_chars: usize) -> String {
    let mut s = String::new();
    for m in middle {
        match m.role {
            Role::User if is_dynamic_context_message(&m.content) => continue,
            Role::User => {
                s.push_str("[user] ");
                s.push_str(&m.content);
            }
            Role::Assistant => {
                s.push_str("[assistant] ");
                s.push_str(&m.content);
                if let Some(tcs) = &m.tool_calls {
                    for tc in tcs {
                        s.push_str(&format!(
                            "\n  → {}({})",
                            tc.name,
                            head(&tc.arguments_json, TOOL_ARGS_CHARS)
                        ));
                    }
                }
            }
            Role::Tool => {
                s.push_str(&format!(
                    "[tool result {}] ",
                    m.tool_call_id.as_deref().unwrap_or("?")
                ));
                s.push_str(&head_tail(&m.content, tool_output_max_chars));
            }
            Role::System => continue,
        }
        s.push_str("\n\n");
    }
    s
}

fn mechanical_summary(middle: &[ChatMessage]) -> String {
    let mut items: Vec<String> = Vec::new();
    let mut user_items = Vec::new();
    for m in middle {
        match m.role {
            Role::User
                if is_dynamic_context_message(&m.content) || is_recitation_message(&m.content) =>
            {
                continue
            }
            // 旧摘要走单独预算（见 `FALLBACK_ABSORBED_SUMMARY_CHARS`），否则降级会把历史砍没。
            Role::User if m.content.starts_with(SUMMARY_MARKER) => items.push(format!(
                "- prior summary: {}\n",
                head_tail(&m.content, FALLBACK_ABSORBED_SUMMARY_CHARS)
            )),
            Role::User => {
                user_items.push(items.len());
                let excerpt = head_tail(&m.content, FALLBACK_ITEM_CHARS).replace('\n', " ");
                items.push(format!("- user: {excerpt}\n"));
            }
            Role::Assistant => {
                if !m.content.trim().is_empty() {
                    items.push(format!(
                        "- assistant: {}\n",
                        head(&m.content, FALLBACK_ITEM_CHARS)
                    ));
                }
                for tc in m.tool_calls.iter().flatten() {
                    items.push(format!(
                        "- called {}({})\n",
                        tc.name,
                        head(&tc.arguments_json, FALLBACK_ITEM_CHARS)
                    ));
                }
            }
            Role::Tool => items.push(format!(
                "  result: {}\n",
                head(&m.content, FALLBACK_ITEM_CHARS)
            )),
            Role::System => {}
        }
    }

    const HEADER: &str = "## Compacted history (automatic, model summary unavailable)\n";
    let mut summary = String::from(HEADER);
    if items.iter().map(String::len).sum::<usize>() + HEADER.len() <= FALLBACK_TOTAL_BYTES {
        summary.extend(items);
        return summary;
    }

    // Only shrink a large prior summary if the complete list would overflow.
    // Keep space for a later user correction and the last result.
    for item in &mut items {
        if item.len() > FALLBACK_TOTAL_BYTES / 2 {
            *item = fallback_byte_excerpt(item);
        }
    }

    // Reserve room for the first task, the latest result and user changes
    // buried between tool batches. Emit all selected items in source order.
    let mut remaining = FALLBACK_TOTAL_BYTES - HEADER.len() - 96;
    let mut keep = vec![false; items.len()];
    for i in [0, items.len() - 1] {
        if !keep[i] && items[i].len() <= remaining {
            keep[i] = true;
            remaining -= items[i].len();
        }
    }
    let mut user_budget = remaining / 2;
    for &i in user_items.iter().rev() {
        if !keep[i] && items[i].len() <= user_budget {
            keep[i] = true;
            user_budget -= items[i].len();
            remaining -= items[i].len();
        }
    }
    let mut head_budget = remaining / 2;
    for (i, item) in items.iter().enumerate() {
        if keep[i] {
            continue;
        }
        if item.len() > head_budget {
            break;
        }
        keep[i] = true;
        remaining -= item.len();
        head_budget -= item.len();
    }
    for (i, item) in items.iter().enumerate().rev() {
        if !keep[i] && item.len() <= remaining {
            keep[i] = true;
            remaining -= item.len();
        }
    }
    let dropped = keep.iter().filter(|&&shown| !shown).count();
    if dropped > 0 {
        summary.push_str(&format!(
            "- … ({dropped} items omitted: fallback summary budget)\n"
        ));
    }
    for (item, shown) in items.into_iter().zip(keep) {
        if shown {
            summary.push_str(&item);
        }
    }
    summary
}

// A 4,000-character CJK summary can exceed the entire 8,000-byte budget.
// Keep both ends at UTF-8 boundaries instead of discarding the whole item.
fn fallback_byte_excerpt(excerpt: &str) -> String {
    const MARK: &str = "\n[… omitted …]\n";
    let mut left = (FALLBACK_TOTAL_BYTES / 2 - MARK.len()) / 2;
    let mut right = excerpt.len() - left;
    while !excerpt.is_char_boundary(left) {
        left -= 1;
    }
    while !excerpt.is_char_boundary(right) {
        right += 1;
    }
    format!("{}{MARK}{}", &excerpt[..left], &excerpt[right..])
}

fn head(s: &str, max: usize) -> String {
    let flat = s.replace('\n', " ");
    if flat.chars().count() <= max {
        return flat;
    }
    let mut out: String = flat.chars().take(max).collect();
    out.push('…');
    out
}

/// 省略标记的长度上界（用最大可能被丢弃的字符数估算，实际只会更短）。
fn head_tail_marker_upper_chars(total_chars: usize) -> usize {
    format!(
        "\n[… {} chars omitted ({} tokens) …]\n",
        total_chars,
        total_chars / CHARS_PER_TOKEN
    )
    .chars()
    .count()
}

/// 保留头尾、中间用省略标记代替；**结果长度严格 ≤ `max_chars`**。
///
/// 「严格 ≤」不是洁癖：清闸在**每轮**都会跑一遍，判据是「长度 > 阈值就剪」。
/// 若本函数返回值仍超阈值（早期版本把省略标记漏在预算外，`max=100` 实际产出 138），
/// 同一条 tool result 就会被每轮重复剪一次，剪到收敛不了——幂等性直接失效。
pub fn head_tail(s: &str, max_chars: usize) -> String {
    let n = s.chars().count();
    if max_chars == 0 || n <= max_chars {
        return s.to_string();
    }
    let marker_upper = head_tail_marker_upper_chars(n);
    let body = max_chars.saturating_sub(marker_upper);
    // 预算连标记都放不下：退化成纯头截断，宁可丢标记也不能破预算。
    if body < 8 {
        return s.chars().take(max_chars).collect();
    }
    let half = body / 2;
    let head: String = s.chars().take(half).collect();
    let tail: String = s.chars().skip(n - half).collect();
    let dropped = n - 2 * half;
    format!(
        "{head}\n[… {dropped} chars omitted ({} tokens) …]\n{tail}",
        dropped / CHARS_PER_TOKEN
    )
}

const CONTINUATION_PREP_MAX_PASSES: usize = 8;

pub fn prepare_continuation_history(cfg: &CompactionConfig, history: &mut Vec<ChatMessage>) {
    prepare_history(cfg, history, false);
}

pub(crate) fn prepare_history(
    cfg: &CompactionConfig,
    history: &mut Vec<ChatMessage>,
    keep_context_candidate: bool,
) {
    laji_core::repair_dangling_tool_calls(history);
    history.retain(|m| m.role != Role::System);
    if !keep_context_candidate {
        history.retain(|m| m.role != Role::User || !is_dynamic_context_message(&m.content));
    }
    // Event sequences belong to the source Run. The next Run records its own batch cursor.
    for message in history.iter_mut() {
        message.tool_batch_after_seq = None;
    }
    // recitation 只应活在**模型请求副本**的末尾；这里一并兜底过滤，
    // 防止某条注入路径回归后把过期 recitation 永久留在持久 history 里。
    history.retain(|m| !is_recitation_message(&m.content));
    if cfg.enabled() {
        let pipeline = CompactionPipeline::new(cfg);
        for _ in 0..CONTINUATION_PREP_MAX_PASSES {
            if !cfg.should_compact(history, 0, 0, 0, 0, false, &[]) {
                break;
            }
            if pipeline.compact_mechanical(history) {
                continue;
            }
            if pipeline.truncate_stale_tool_outputs(history) {
                continue;
            }
            break;
        }
    }
    // 压缩后的历史是续跑 Run 的起点：切点造出的孤立结果必须在这里收敛，否则新 Run 的
    // 第一条请求就被网关 400，而这条线程之后每次续跑都会重放同一份坏历史。
    laji_core::enforce_tool_pairing(history);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock_model::{MockModelClient, MockStep};
    use laji_core::ToolCallRecord;

    fn model_cfg() -> ModelConfig {
        ModelConfig::direct("mock", "mock", "")
    }

    fn tool_defs() -> Vec<ToolDefinition> {
        vec![ToolDefinition {
            name: "builtin:read_file".into(),
            description: "read".into(),
            parameters_schema: serde_json::json!({"type":"object"}),
            kind: laji_core::ToolKind::ReadOnly,
        }]
    }

    fn conversation(turns: usize) -> Vec<ChatMessage> {
        let mut m = vec![ChatMessage::system("SYS"), ChatMessage::user("fix the bug")];
        for i in 0..turns {
            m.push(ChatMessage::assistant_with_tools(
                format!("thinking {i}"),
                vec![ToolCallRecord {
                    id: format!("c{i}"),
                    name: "builtin:read_file".into(),
                    arguments_json: format!("{{\"path\":\"f{i}.rs\"}}"),
                }],
            ));
            m.push(ChatMessage::tool_result(format!("c{i}"), "x".repeat(2000)));
        }
        m
    }

    fn cfg() -> CompactionConfig {
        CompactionConfig {
            compact_at_tokens: 1000,
            compact_at_messages: 0,
            keep_recent_turns: 2,
            tool_output_max_chars: 100,
            summary_max_tokens: 500,
            compact_pressure_ratio: 0.0,
            prune_before_compact: true,
            prune_tool_result_chars: 100,
            collapse_stale_reads: true,
            compact_overflow_aggressive: true,
            caveman_enabled: false,
            async_compact_enabled: false,
            extractive_tool_output_enabled: true,
            extractive_tool_output_trigger_chars: 200,
            media_downsample_max_edge: 0,
            media_downsample_jpeg_quality: 85,
            compact_on_milestone: true,
            summary_validate_paths: true,
            send_tool_schemas: false,
        }
    }

    #[tokio::test]
    async fn cache_aware_summary_replays_prefix_with_tools() {
        let model = MockModelClient::new(vec![vec![MockStep::Text(
            "## Completed\n- read f0.rs\n## Key findings\n- foo\n## Files opened and changes made\n- none\n## Open items\n- fix".into(),
        )]]);
        let tools = tool_defs();
        let mut msgs = conversation(5);
        let cfg = cfg();
        let pipeline = CompactionPipeline::new(&cfg);
        let out = pipeline
            .compact(&model, &model_cfg(), &tools, &mut msgs, false)
            .await
            .unwrap();
        assert!(out.cache_aware_summary);
        let seen = model.seen.lock().unwrap();
        let req = &seen[0];
        assert!(req.len() > 2, "prefix + directive");
        assert_eq!(req[0].role, Role::System);
        assert!(req
            .last()
            .unwrap()
            .content
            .contains("Compress the conversation above"));
        assert!(!req
            .last()
            .unwrap()
            .content
            .contains("Transcript to compress"));
    }

    #[tokio::test]
    async fn compaction_keeps_system_and_recent_turns() {
        let model = MockModelClient::new(vec![vec![MockStep::Text(
            "## Completed\n- read f0.rs, f1.rs\n## Key findings\n- foo\n## Files opened and changes made\n- none\n## Open items\n- fix".into(),
        )]]);
        let mut msgs = conversation(5);
        let cfg = cfg();
        CompactionPipeline::new(&cfg)
            .compact(&model, &model_cfg(), &tool_defs(), &mut msgs, false)
            .await
            .unwrap();
        assert_eq!(msgs[0].role, Role::System);
        // `msgs[1]` 现在是**锚点**（原任务 user）：折叠不再删它，否则窗口左沿每轮都要
        // 重新扫描出别的消息（实测 `task_user=184` / `cut=188`，窗口塔成 2–5 条）。
        assert_eq!(msgs[1].content, "fix the bug");
        assert!(msgs[2].content.starts_with(SUMMARY_MARKER));
        assert!(msgs[2].content.contains("compaction_id="));
        assert_eq!(msgs[3].content, "thinking 3");
    }

    #[tokio::test]
    async fn model_failure_falls_back_to_mechanical_summary() {
        let model = MockModelClient::new(vec![vec![MockStep::Fail("500".into())]]);
        let mut msgs = conversation(4);
        let cfg = cfg();
        let out = CompactionPipeline::new(&cfg)
            .compact(&model, &model_cfg(), &tool_defs(), &mut msgs, false)
            .await
            .unwrap();
        assert!(!out.summarized_by_model);
        assert!(
            msgs[2].content.contains("model summary unavailable"),
            "锚点占 [1]，摘要落在 [2]"
        );
    }

    #[test]
    fn directive_requires_five_sections_including_decisions() {
        // 长会话里最贵的信息是「当时否决了什么」；摘要指令必须固定要求这一段。
        for section in [
            "## Completed",
            "## Key findings",
            "## Decisions and reasons",
            "## Files opened and changes made",
            "## Open items",
        ] {
            assert!(
                COMPACTION_DIRECTIVE.contains(section),
                "missing section: {section}"
            );
        }
        assert!(COMPACTION_DIRECTIVE.contains("five sections"));
        // 旧四段摘要仍然可读（按 `## ` 标题分段），不得因新增一段而失效。
        assert!(COMPACTION_DIRECTIVE.contains("No preamble"));
    }

    #[test]
    fn head_tail_marks_omission() {
        // 预算够放省略标记时，必须显式告知模型「这里有东西被省略了」。
        let t = head_tail(&"a".repeat(500), 120);
        assert!(t.contains("chars omitted"));
        assert!(t.starts_with('a') && t.ends_with('a'), "头尾都要保留");
    }

    #[test]
    fn head_tail_without_room_for_marker_degrades_to_plain_truncation() {
        // 预算连标记都放不下时，宁可丢标记也不能破预算——否则清闸每轮重剪。
        let t = head_tail(&"a".repeat(50), 10);
        assert_eq!(t, "aaaaaaaaaa");
    }

    #[test]
    fn head_tail_never_exceeds_budget() {
        // 清闸每轮执行靠「长度 ≤ 阈值」判幂等；返回值一旦超预算就会反复重剪同一条。
        for max in 1..=400usize {
            for n in [max + 1, max * 3, max * 40, 50_000] {
                let out = head_tail(&"x".repeat(n), max);
                assert!(
                    out.chars().count() <= max,
                    "max={max} n={n} produced {} chars",
                    out.chars().count()
                );
            }
        }
    }

    #[test]
    fn head_tail_is_idempotent() {
        let once = head_tail(&"x".repeat(5_000), 300);
        let twice = head_tail(&once, 300);
        assert_eq!(once, twice, "已剪过的正文再剪一次必须原样返回");
    }

    #[test]
    fn head_tail_counts_chinese_in_chars_not_bytes() {
        let t = head_tail(&"中".repeat(1_000), 120);
        assert!(t.chars().count() <= 120);
        assert!(t.contains("中"), "不能因为多字节就整条丢掉");
    }

    #[test]
    fn old_images_change_only_when_compaction_is_enabled_for_the_request() {
        let cfg = cfg();
        let pipeline = CompactionPipeline::new(&cfg);
        let mut messages = vec![ChatMessage::user_with_media("look", vec![
            laji_core::ContentPart::Image {
                mime_type: "image/png".into(),
                source: laji_core::ImageSource::WorkspacePath { path: "screen.png".into() },
            },
        ])];
        messages.extend((0..4).map(|_| ChatMessage::assistant("seen")));
        let before = serde_json::to_value(&messages).unwrap();
        assert!(!pipeline.pre_compact(&mut messages, false).changed());
        assert_eq!(serde_json::to_value(&messages).unwrap(), before);

        let report = pipeline.pre_compact(&mut messages, true);
        assert!(report.changed());
        assert_eq!(report.stripped_images, 1);
        assert!(report.actions.iter().any(|action| action == "stripped_images:1"));
        assert!(messages[0].content.contains("screen.png"));
    }

    #[test]
    fn mechanical_fold_keeps_current_context_verbatim() {
        let mut messages = conversation(5);
        let context = "[Context]\ncurrent workspace rules";
        messages.insert(2, ChatMessage::user(context));

        let cfg = cfg();
        let pipeline = CompactionPipeline::new(&cfg);
        assert!(pipeline.compact_mechanical(&mut messages));
        assert_eq!(messages.iter().filter(|m| m.content == context).count(), 1);
        let summary = messages
            .iter()
            .find(|m| m.content.starts_with(SUMMARY_MARKER));
        assert!(!summary.unwrap().content.contains("current workspace rules"));
    }

    #[test]
    fn fallback_preserves_user_corrections_amid_tool_noise() {
        for position in [12, 60, 98] {
            let mut middle = vec![ChatMessage::assistant("log".repeat(200)); 112];
            middle[0] = ChatMessage::user("first request");
            middle[position] = ChatMessage::user(format!(
                "接口约束：{}\n不要修改公开 API，保留 v2 兼容。",
                "背景资料".repeat(150)
            ));
            middle[105] = ChatMessage::user("Keep the migration reversible.");
            middle[111] = ChatMessage::assistant("work still pending");
            let summary = mechanical_summary(&middle);
            for required in [
                "first request",
                "接口约束",
                "保留 v2 兼容",
                "Keep the migration reversible.",
                "work still pending",
            ] {
                assert_eq!(
                    summary.matches(required).count(),
                    1,
                    "position {position}, missing {required}"
                );
            }
            assert!(summary.len() <= FALLBACK_TOTAL_BYTES + 128);
        }
    }

    #[test]
    fn fallback_keeps_both_ends_of_large_non_ascii_prior_summary() {
        let prior = ChatMessage::user(format!(
            "{SUMMARY_MARKER} first-decision {} last-decision",
            "历史".repeat(4000)
        ));
        let summary = mechanical_summary(&[prior, ChatMessage::assistant("pending")]);
        assert!(summary.contains("first-decision"));
        assert!(summary.contains("last-decision"));
        assert!(summary.contains("pending"));
        assert!(summary.len() <= FALLBACK_TOTAL_BYTES + 128);
    }

    #[test]
    fn fallback_balances_prior_summary_and_later_corrections_only_on_overflow() {
        let history = format!("{SUMMARY_MARKER} first {} last", "历史".repeat(1230));
        let mut middle = vec![ChatMessage::user(&history)];
        assert!(mechanical_summary(&middle).contains(&history));
        middle.extend(vec![ChatMessage::assistant("tool log".repeat(40)); 500]);
        middle[210] = ChatMessage::user(format!("{}保留现有 API", "原因".repeat(100)));
        middle[500] = ChatMessage::assistant(format!("pending {}", "日志".repeat(100)));
        let s = mechanical_summary(&middle);
        for required in ["first", "last", "保留现有 API", "pending"] {
            assert!(s.contains(required), "missing {required}");
        }
        assert!(s.len() <= FALLBACK_TOTAL_BYTES);
    }

    #[test]
    fn mechanical_summary_stays_within_total_budget() {
        // 460 项清单会到 8 万字符（本机实测 82,635）：逐项 240 字符只管单项，
        // 没有总长上限时折叠会把中间段整段搬回来。
        let middle: Vec<ChatMessage> = (0..400)
            .map(|i| ChatMessage::user(format!("item {i} {}", "长".repeat(200))))
            .collect();
        let s = mechanical_summary(&middle);
        assert!(
            s.len() <= FALLBACK_TOTAL_BYTES + 128,
            "total budget busted: {} bytes",
            s.len()
        );
        assert!(s.contains("items omitted"), "中间项必须显式标出被丢弃");
        assert!(s.contains("item 0 "), "最早的任务要保留（头）");
        assert!(s.contains("item 399 "), "最近的决定要保留（尾）");
    }

    #[test]
    fn mechanical_summary_keeps_everything_within_budget() {
        let middle = vec![ChatMessage::user("small"), ChatMessage::assistant("ok")];
        let s = mechanical_summary(&middle);
        assert!(!s.contains("items omitted"));
        assert!(s.contains("small") && s.contains("ok"));
    }

    #[test]
    fn anchor_id_survives_tail_growth() {
        // 折叠窗口贴着保留区滑动（实测 cut 随尾巴移动），但锚点那条 user 消息不变——
        // 拒绝记忆靠的正是这个：否则每轮都会重新发起一次摘要调用。
        let cfg = cfg();
        let pipeline = CompactionPipeline::new(&cfg);
        let base = conversation(6);
        let mut grown = base.clone();
        grown.extend(conversation(2).into_iter().skip(2));
        let p1 = pipeline.resolve_plan(&base, false).expect("base foldable");
        let p2 = pipeline
            .resolve_plan(&grown, false)
            .expect("grown foldable");
        assert_ne!(p1.cut, p2.cut, "前提：窗口确实随尾巴滑动");
        assert_eq!(fold_anchor_id(&base, &p1), fold_anchor_id(&grown, &p2));
    }

    #[tokio::test]
    async fn fold_that_does_not_pay_is_reverted() {
        // 摘要比被替换的中间段还长时必须回滚：否则「压缩」是净亏（dev 上 137 次里 136 次变大）。
        let model = MockModelClient::new(vec![vec![MockStep::Text(
            "无关正文，长到比原文还长。".repeat(2_000),
        )]]);
        let mut cfg = cfg();
        cfg.summary_validate_paths = false; // 这一例要的是「模型给了超长摘要」，不是校验分支
        let pipeline = CompactionPipeline::new(&cfg);
        let mut msgs = conversation(6);
        let plan = pipeline.resolve_plan(&msgs, false).expect("foldable");
        let before = msgs.clone();
        let out = pipeline
            .summarize_and_apply(
                &model,
                &model_cfg(),
                &[],
                &mut msgs,
                &plan,
                &PreCompactReport::default(),
                "[]",
            )
            .await;
        assert!(
            out.is_none(),
            "不划算的折叠必须返回 None（调用方据此记下锚点）"
        );
        assert_eq!(msgs.len(), before.len(), "历史必须回滚到折叠前");
        assert_eq!(
            estimate_messages_tokens(&msgs),
            estimate_messages_tokens(&before)
        );
    }

    #[test]
    fn mechanical_summary_keeps_prior_summary_readable() {
        // 旧摘要走单独预算：桉 240 字符砍等于把整段历史砍没。
        let prior = format!(
            "{SUMMARY_MARKER} compaction_id=abc\n\n{}",
            "旧摘要正文。".repeat(400)
        );
        let middle = vec![ChatMessage::user(prior), ChatMessage::user("x")];
        let s = mechanical_summary(&middle);
        assert!(s.contains("prior summary:"), "旧摘要必须单独标识");
        assert!(
            s.contains(&"旧摘要正文。".repeat(50)),
            "旧摘要不能被砍到 240 字符"
        );
    }

    #[tokio::test]
    async fn fold_keeps_its_anchor_and_stays_single() {
        // 左沿必须固定在原任务上（否则窗口塔成 2–5 条），且旧摘要要被吸收、不能累积。
        let summary = "## Completed\n- read f0.rs\n## Key findings\n- foo\n## Decisions and reasons\n- bar\n## Files opened and changes made\n- none\n## Open items\n- fix";
        let model = MockModelClient::new(vec![
            vec![MockStep::Text(summary.into())],
            vec![MockStep::Text(summary.into())],
        ]);
        let mut msgs = conversation(6);
        let cfg = cfg();
        let pipeline = CompactionPipeline::new(&cfg);
        pipeline
            .compact(&model, &model_cfg(), &tool_defs(), &mut msgs, false)
            .await
            .unwrap();
        assert_eq!(msgs[1].content, "fix the bug", "锚点必须留在原位");
        assert!(msgs[2].content.starts_with(SUMMARY_MARKER));
        // 对话继续：新的一轮把折叠区重新撑开，这时旧摘要落在新折叠段**内部**。
        msgs.extend(conversation(4).into_iter().skip(2));
        pipeline
            .compact(&model, &model_cfg(), &tool_defs(), &mut msgs, false)
            .await
            .unwrap();
        let summaries = msgs
            .iter()
            .filter(|m| m.content.starts_with(SUMMARY_MARKER))
            .count();
        assert_eq!(summaries, 1, "两次折叠后只应剩一条摘要（旧摘要被吸收）");
        assert_eq!(msgs[1].content, "fix the bug", "锚点第二次仍不得滑走");
        assert!(
            COMPACTION_DIRECTIVE.contains("absorb"),
            "吸收必须写进摘要指令，而不是靠位置巧合"
        );
    }

    // ── 压缩后的确定性任务态（`## Task state`）───────────────────────────────
    //
    // 摘要由模型写，会漏、会美化。这两类信息（还剩哪些 todo、已经动过哪些文件）
    // 直接决定下一步动作，所以必须从 tool call 参数里**读**出来，而不是让模型转述。

    fn todos_call(id: &str, json: serde_json::Value) -> ChatMessage {
        ChatMessage::assistant_with_tools(
            "planning",
            vec![ToolCallRecord {
                id: id.into(),
                name: "builtin:update_todos".into(),
                arguments_json: json.to_string(),
            }],
        )
    }

    fn write_call(id: &str, json: serde_json::Value) -> ChatMessage {
        ChatMessage::assistant_with_tools(
            "editing",
            vec![ToolCallRecord {
                id: id.into(),
                name: "builtin:write_file".into(),
                arguments_json: json.to_string(),
            }],
        )
    }

    #[test]
    fn task_state_block_reads_todos_and_written_paths_from_tool_calls() {
        let msgs = vec![
            ChatMessage::user("fix the bug"),
            todos_call(
                "t1",
                serde_json::json!({"todos": [
                    {"content": "read the parser", "status": "completed"},
                    {"content": "patch the lexer", "status": "in_progress"},
                    {"content": "add a regression test", "status": "pending"}
                ]}),
            ),
            ChatMessage::tool_result("t1", "ok"),
            write_call(
                "w1",
                serde_json::json!({"path": "src/lexer.rs", "content": "fn a() { /* 正文 */ }"}),
            ),
        ];
        let block = task_state_block(&msgs).expect("有状态就该出块");
        // in_progress 与 pending 都算「没做完」，只有 completed 从清单里消失。
        assert!(block.contains("2 open / 3 total (1 done)"), "{block}");
        assert!(
            block.contains("▶ patch the lexer"),
            "in_progress 必须可辨：{block}"
        );
        assert!(
            !block.contains("read the parser"),
            "已完成的步骤不该再占上下文：{block}"
        );
        assert!(block.contains("src/lexer.rs"), "{block}");
        assert!(
            !block.contains("fn a()"),
            "工具正文绝不能被当成路径塞进来：{block}"
        );
        assert!(block.contains("Do not re-do finished items"), "{block}");
    }

    #[test]
    fn task_state_block_is_absent_when_nothing_was_recorded() {
        // 纯只读对话没有「任务态」可言，硬塞一个空块只会浪费 token。
        let msgs = conversation(2);
        assert!(task_state_block(&msgs).is_none());
        // 空历史同样没有状态可言。
        assert!(task_state_block(&[]).is_none());
    }

    #[test]
    fn task_state_block_latest_todos_win() {
        // 多轮 update_todos 里只有最后一份是真相，早期的列表必须被覆盖。
        let mut msgs = vec![ChatMessage::user("fix the bug")];
        msgs.push(todos_call(
            "t1",
            serde_json::json!({"todos": [{"content": "stale step", "status": "pending"}]}),
        ));
        msgs.push(todos_call(
            "t2",
            serde_json::json!({"todos": [{"content": "fresh step", "status": "pending"}]}),
        ));
        let block = task_state_block(&msgs).unwrap();
        assert!(block.contains("fresh step"), "{block}");
        assert!(!block.contains("stale step"), "{block}");
    }

    #[test]
    fn paths_in_args_only_accepts_explicit_path_keys() {
        assert_eq!(
            paths_in_args(&serde_json::json!({"path": "a.rs"}).to_string()),
            vec!["a.rs".to_string()]
        );
        // 数组形态（批量编辑）：字符串与 {path} 对象都要认。
        let batch = serde_json::json!({"files": ["a.rs", {"path": "b.rs"}]}).to_string();
        assert_eq!(
            paths_in_args(&batch),
            vec!["a.rs".to_string(), "b.rs".to_string()]
        );
        // 正文里带换行的字符串不是路径。
        let body = serde_json::json!({"path": "line1\nline2"}).to_string();
        assert!(paths_in_args(&body).is_empty());
        // 非法 JSON 不 panic。
        assert!(paths_in_args("{not json").is_empty());
    }

    #[test]
    fn span_copy_is_written_once_and_is_readable() {
        let dir = tempfile::tempdir().unwrap();
        let body = r#"[{"role":"user","content":"原始历史"}]"#;
        let rel = write_compaction_span(dir.path(), "abcd1234", body).expect("写成功");
        assert_eq!(rel, ".laji/compaction/abcd1234.json");
        let abs = dir
            .path()
            .join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        assert_eq!(std::fs::read_to_string(&abs).unwrap(), body);
        // 幂等：重复调用返回同一路径，不重复写。
        assert_eq!(
            write_compaction_span(dir.path(), "abcd1234", body).as_deref(),
            Some(rel.as_str())
        );
    }

    #[test]
    fn span_copy_gives_up_instead_of_writing_a_giant_file() {
        let dir = tempfile::tempdir().unwrap();
        let huge = "x".repeat(8 * 1024 * 1024 + 1);
        assert!(write_compaction_span(dir.path(), "big", &huge).is_none());
        assert!(!dir.path().join(".laji").exists(), "放弃时不该留下空目录");
    }

    #[tokio::test]
    async fn summary_message_carries_task_state_and_span_pointer() {
        // 端到端形状：压缩后那条摘要是「摘要 + 确定性任务态 + 原文副本指针」，
        // 缺任何一段，模型压缩后就会要么重做已完成的事，要么谎称看不到之前的细节。
        let mut msgs = vec![ChatMessage::user("fix the bug")];
        msgs.push(todos_call(
            "t1",
            serde_json::json!({"todos": [{"content": "patch the lexer", "status": "in_progress"}]}),
        ));
        msgs.push(ChatMessage::tool_result("t1", "ok"));
        msgs.push(write_call(
            "w1",
            serde_json::json!({"path": "src/lexer.rs", "content": "x"}),
        ));
        msgs.push(ChatMessage::tool_result("w1", "written"));
        msgs.extend(conversation(4).into_iter().skip(2));

        let dir = tempfile::tempdir().unwrap();
        let model = MockModelClient::new(vec![vec![MockStep::Text(
            "## Completed\n- read f0.rs\n## Key findings\n- foo\n## Decisions and reasons\n- bar\n## Files opened and changes made\n- src/lexer.rs\n## Open items\n- patch lexer".into(),
        )]]);
        let cfg = cfg();
        let pipeline = CompactionPipeline::new(&cfg).with_workspace(dir.path());
        let out = pipeline
            .compact(&model, &model_cfg(), &tool_defs(), &mut msgs, false)
            .await
            .expect("可折叠");
        let summary = &msgs
            .iter()
            .find(|m| m.content.starts_with(SUMMARY_MARKER))
            .expect("压缩后必须有摘要")
            .content;
        assert!(summary.starts_with(SUMMARY_MARKER), "{summary}");
        assert!(summary.contains("## Task state"), "{summary}");
        assert!(summary.contains("patch the lexer"), "{summary}");
        assert!(summary.contains("src/lexer.rs"), "{summary}");
        assert!(
            summary.contains(&format!(".laji/compaction/{}.json", out.compaction_id)),
            "摘要必须指向原文副本：{summary}"
        );
        assert!(
            dir.path()
                .join(".laji")
                .join("compaction")
                .join(format!("{}.json", out.compaction_id))
                .exists(),
            "指针指向的文件必须真的存在"
        );
    }
}
