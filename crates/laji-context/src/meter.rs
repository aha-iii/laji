//! TokenMeter：纯函数计量下一请求的 prompt 压力（domain 层，无 store/HTTP 依赖）。
//!
//! 规则见 `docs/CONTEXT-ENGINE-V2-DESIGN.md` §3.3：
//! - 有 provider baseline → 锚定 `input_tokens`，仅对新增 message tail 启发式加价；
//! - 无 baseline → 对全量 messages 做 `estimate_messages_tokens`；
//! - envelope 拆分为 static / dynamic / history，供 ContextBreakdown 展示。

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

use laji_core::{ChatMessage, Role, ToolDefinition};

use crate::envelope::is_dynamic_context_message;
use crate::estimate_messages_tokens;

/// 上一轮模型调用上报的 prompt 用量快照。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProviderBaseline {
    pub input_tokens: u32,
    /// 产生 baseline 时 `messages.len()`；用于只对 tail 计价。
    pub message_count: usize,
    /// 产生 baseline 时的 envelope / tool schema 指纹；变化则禁用 tail 锚定。
    pub surface_revision: u64,
}

/// TokenMeter 输入。
#[derive(Debug, Clone, Copy)]
pub struct TokenMeterInput<'a> {
    pub messages: &'a [ChatMessage],
    pub provider_baseline: Option<ProviderBaseline>,
    /// 当前 message surface + tools 的 revision；与 baseline 不一致时不 tail 锚定。
    pub surface_revision: u64,
}

/// 工具 schema 指纹（name + parameters_schema 稳定序列化）。
pub fn tool_schema_fingerprint(tools: &[ToolDefinition]) -> u64 {
    let mut hasher = DefaultHasher::new();
    for t in tools {
        t.name.hash(&mut hasher);
        t.parameters_schema.to_string().hash(&mut hasher);
    }
    hasher.finish()
}

/// 仅 `[Context]` user 段内容的 fingerprint（用于续轮 skip 判定）。
pub fn dynamic_context_revision(messages: &[ChatMessage]) -> u64 {
    let mut hasher = DefaultHasher::new();
    for m in messages {
        if m.role == Role::User && is_dynamic_context_message(&m.content) {
            m.content.hash(&mut hasher);
            break;
        }
    }
    hasher.finish()
}

/// 从 model 请求副本中去掉 `[Context]` user（dynamic 未变时续轮省略重发）。
pub fn omit_dynamic_context_messages(messages: &[ChatMessage]) -> Vec<ChatMessage> {
    messages
        .iter()
        .filter(|m| !(m.role == Role::User && is_dynamic_context_message(&m.content)))
        .cloned()
        .collect()
}

/// 新 Run 组装时将 `[Context]` 放在继承历史之后。工具循环应在原位重发此块，
/// 让新消息追加在已发送的完整前缀之后。
/// 恢复核对等特殊请求可要求最后一条用户消息保持在末尾。
pub fn relocate_dynamic_context_to_tail(
    messages: &mut Vec<ChatMessage>,
    preserve_last_user: bool,
) {
    let Some(pos) = messages
        .iter()
        .position(|m| m.role == Role::User && is_dynamic_context_message(&m.content))
    else {
        return;
    };
    if pos == messages.len() - 1 {
        return;
    }
    let msg = messages.remove(pos);
    let insert_at = if preserve_last_user && messages.last().is_some_and(|m| m.role == Role::User) {
        messages.len() - 1
    } else {
        messages.len()
    };
    messages.insert(insert_at, msg);
}

/// static system、[Context] user 与 tool schema 的组合 revision。
pub fn surface_revision(messages: &[ChatMessage], tool_fingerprint: u64) -> u64 {
    let mut hasher = DefaultHasher::new();
    tool_fingerprint.hash(&mut hasher);
    if messages.first().is_some_and(|m| m.role == Role::System) {
        messages[0].content.hash(&mut hasher);
    }
    for m in messages {
        if m.role == Role::User && is_dynamic_context_message(&m.content) {
            m.content.hash(&mut hasher);
            break;
        }
    }
    hasher.finish()
}

/// 一次计量读数。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TokenMeterReading {
    /// 下一请求估算 prompt token（压缩判据用）。
    pub request_pressure_tokens: u32,
    pub estimated_from_provider: bool,
    pub static_prefix_tokens: u32,
    pub dynamic_context_tokens: u32,
    pub history_tokens: u32,
    pub surface_tokens: u32,
    /// 其中的 Image parts 合计（vision token）。图片不是 0 成本，判据必须看得见。
    pub image_tokens: u32,
}

/// 压缩触发判据（与 `[context]` 配置字段对应）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CompactionThresholds {
    pub enabled: bool,
    pub compact_at_tokens: u32,
    pub compact_at_messages: usize,
    pub compact_pressure_ratio: f32,
}

/// 是否应进入压缩流水线。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompactionDecision {
    Skip,
    Compact {
        force: bool,
        reason: CompactionReason,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompactionReason {
    ContextOverflow,
    AbsoluteTokens,
    MessageCount,
    PressureRatio,
}

/// 计量当前 message surface。
pub fn measure(input: &TokenMeterInput<'_>) -> TokenMeterReading {
    let (static_prefix_tokens, dynamic_context_tokens, history_tokens) =
        split_envelope_layers(input.messages);
    let surface_tokens = estimate_messages_tokens(input.messages);
    let image_tokens = crate::messages_image_tokens(input.messages);

    if let Some(base) = input.provider_baseline {
        let revision_match = base.surface_revision == input.surface_revision;
        if revision_match && base.message_count > 0 && base.message_count <= input.messages.len() {
            let tail = &input.messages[base.message_count..];
            let tail_est = estimate_messages_tokens(tail);
            return TokenMeterReading {
                request_pressure_tokens: base.input_tokens.saturating_add(tail_est),
                estimated_from_provider: true,
                static_prefix_tokens,
                dynamic_context_tokens,
                history_tokens,
                surface_tokens,
                image_tokens,
            };
        }
        if base.input_tokens > 0 {
            return TokenMeterReading {
                request_pressure_tokens: base.input_tokens.max(surface_tokens),
                estimated_from_provider: true,
                static_prefix_tokens,
                dynamic_context_tokens,
                history_tokens,
                surface_tokens,
                image_tokens,
            };
        }
    }

    TokenMeterReading {
        request_pressure_tokens: surface_tokens,
        estimated_from_provider: false,
        static_prefix_tokens,
        dynamic_context_tokens,
        history_tokens,
        surface_tokens,
        image_tokens,
    }
}

/// 结合配置与可读压缩 plan 决定是否压缩。
pub fn compaction_decision(
    reading: &TokenMeterReading,
    thresholds: &CompactionThresholds,
    message_count: usize,
    max_context_tokens: u32,
    force_overflow: bool,
    can_compact: bool,
) -> CompactionDecision {
    if force_overflow {
        return if can_compact {
            CompactionDecision::Compact {
                force: true,
                reason: CompactionReason::ContextOverflow,
            }
        } else {
            CompactionDecision::Skip
        };
    }
    if !thresholds.enabled {
        return CompactionDecision::Skip;
    }
    let tokens = reading.request_pressure_tokens;
    let abs_limit = absolute_token_limit(thresholds, max_context_tokens);
    if abs_limit > 0 && tokens > abs_limit {
        return CompactionDecision::Compact {
            force: false,
            reason: CompactionReason::AbsoluteTokens,
        };
    }
    if thresholds.compact_at_messages > 0 && message_count > thresholds.compact_at_messages {
        return CompactionDecision::Compact {
            force: false,
            reason: CompactionReason::MessageCount,
        };
    }
    if let Some(limit) = pressure_limit(thresholds, max_context_tokens) {
        if tokens > limit {
            return CompactionDecision::Compact {
                force: false,
                reason: CompactionReason::PressureRatio,
            };
        }
    }
    CompactionDecision::Skip
}

/// 窗口比例触发线：`ceil(ratio × max_context_tokens)`；比例或窗口未配置时为 `None`。
///
/// 这是压缩的**上限锚点**——所有绝对阈值都被它封顶，触发点不会逼近窗口边界。
pub fn pressure_limit(thresholds: &CompactionThresholds, max_context_tokens: u32) -> Option<u32> {
    (thresholds.compact_pressure_ratio > 0.0 && max_context_tokens > 0)
        .then(|| (max_context_tokens as f32 * thresholds.compact_pressure_ratio).ceil() as u32)
}

/// 绝对 token 触发线，受窗口封顶：`min(compact_at_tokens, pressure_limit)`。
///
/// 窗口或比例未配置时返回配置原值；`compact_at_tokens == 0` 表示关闭，返回 `0`。
fn absolute_token_limit(thresholds: &CompactionThresholds, max_context_tokens: u32) -> u32 {
    if thresholds.compact_at_tokens == 0 {
        return 0;
    }
    match pressure_limit(thresholds, max_context_tokens) {
        Some(cap) => thresholds.compact_at_tokens.min(cap),
        None => thresholds.compact_at_tokens,
    }
}

/// 判据用的有效窗口：profile 声明了就用它，声明 `0`（未知）时按模型族取保守下界。
///
/// 为什么必须兜底：`[model.profiles].max_context_tokens = 0` 的语义是「未知」，而
/// [`pressure_limit`] 在窗口为 0 时返回 `None`——比例闸因此**静默失效**，只剩“网关报
/// 超限后强制压缩”兜底（本机实测两次压缩都发生在溢出之后，且 58% 的压缩事件反而
/// 把上下文变大）。判据不能因为“没填配置”就消失。
///
/// 「保守下界」的含意：宁可压得略早，也不要等网关 400；它不承诺真实窗口，真超限时
/// 仍由 `force_overflow` 兜底。注释中未列出的模型族一律按 128K 估。
pub fn effective_context_window(declared: u32, model_id: &str) -> u32 {
    if declared > 0 {
        return declared;
    }
    let id = model_id.to_ascii_lowercase();
    if id.contains("gemini-1.5")
        || id.contains("gemini-2")
        || id.contains("gemini-3")
        || id.contains("gemini-4")
        || id.contains("gpt-4.1")
    {
        1_000_000
    } else if id.contains("gpt-5") {
        400_000
    } else if id.contains("claude")
        || id.starts_with("o1")
        || id.contains("/o1")
        || id.starts_with("o3")
        || id.contains("/o3")
        || id.starts_with("o4")
        || id.contains("/o4")
    {
        200_000
    } else {
        128_000
    }
}

#[cfg(test)]
mod absolute_limit_tests {
    use super::*;

    fn thresholds(tokens: u32, ratio: f32) -> CompactionThresholds {
        CompactionThresholds {
            enabled: true,
            compact_at_tokens: tokens,
            compact_at_messages: 0,
            compact_pressure_ratio: ratio,
        }
    }

    #[test]
    fn absolute_limit_is_capped_by_window_ratio() {
        // 配置 500k 超过窗口 50%（500），应被压到 500。
        assert_eq!(absolute_token_limit(&thresholds(500_000, 0.5), 1_000), 500);
    }

    #[test]
    fn absolute_limit_below_cap_is_kept() {
        assert_eq!(absolute_token_limit(&thresholds(200, 0.5), 1_000), 200);
    }

    #[test]
    fn absolute_limit_stands_when_window_unknown() {
        assert_eq!(absolute_token_limit(&thresholds(8_000, 0.5), 0), 8_000);
    }

    #[test]
    fn zero_absolute_limit_disables_gate() {
        assert_eq!(absolute_token_limit(&thresholds(0, 0.5), 1_000), 0);
    }

    #[test]
    fn declared_window_wins() {
        assert_eq!(effective_context_window(64_000, "deepseek-flash"), 64_000);
        assert_eq!(
            effective_context_window(1_000_000, "claude-opus-4"),
            1_000_000
        );
    }

    #[test]
    fn unknown_window_falls_back_conservatively() {
        assert_eq!(effective_context_window(0, "deepseek-flash"), 128_000);
        assert_eq!(effective_context_window(0, "claude-sonnet-4"), 200_000);
        assert_eq!(effective_context_window(0, "some-local-llm"), 128_000);
    }

    #[test]
    fn unknown_window_no_longer_disables_ratio_gate() {
        let th = thresholds(0, 0.6);
        let reading = TokenMeterReading {
            request_pressure_tokens: 80_000,
            estimated_from_provider: false,
            static_prefix_tokens: 0,
            dynamic_context_tokens: 0,
            history_tokens: 80_000,
            surface_tokens: 0,
            image_tokens: 0,
        };
        // 现状：profile 声明 0 → 比例算不出线 → 永不触发
        assert_eq!(pressure_limit(&th, 0), None);
        assert!(matches!(
            compaction_decision(&reading, &th, 10, 0, false, true),
            CompactionDecision::Skip
        ));
        // 兜底后：同一读数在同一阈值下被判为比例超限
        let window = effective_context_window(0, "deepseek-flash");
        assert_eq!(pressure_limit(&th, window), Some(76_800));
        assert!(matches!(
            compaction_decision(&reading, &th, 10, window, false, true),
            CompactionDecision::Compact {
                reason: CompactionReason::PressureRatio,
                ..
            }
        ));
    }
}

/// history 层 token（不含 static / `[Context]` user）。
pub fn history_layer_tokens(messages: &[ChatMessage]) -> u32 {
    split_envelope_layers(messages).2
}

/// envelope 三层 token 粗算（static system / `[Context]` user / 其余 history）。
pub fn split_envelope_layers(messages: &[ChatMessage]) -> (u32, u32, u32) {
    let mut static_tokens = 0;
    let mut dynamic_tokens = 0;
    let mut history_tokens = 0;
    for (i, message) in messages.iter().enumerate() {
        let tokens = estimate_messages_tokens(std::slice::from_ref(message));
        if i == 0 && message.role == Role::System {
            static_tokens = tokens;
        } else if message.role == Role::User && is_dynamic_context_message(&message.content) {
            dynamic_tokens += tokens;
        } else {
            history_tokens += tokens;
        }
    }
    (static_tokens, dynamic_tokens, history_tokens)
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ChatMessage;

    #[test]
    fn counts_anchored_context_separately_from_history() {
        let sys = ChatMessage::system("system");
        let context = ChatMessage::user("[Context]\nworkspace facts");
        let history = [
            ChatMessage::user("new task"),
            ChatMessage::assistant("answer"),
        ];
        let messages = [
            sys.clone(),
            history[0].clone(),
            context.clone(),
            history[1].clone(),
        ];
        assert_eq!(
            split_envelope_layers(&messages),
            (
                estimate_messages_tokens(&[sys]),
                estimate_messages_tokens(&[context]),
                estimate_messages_tokens(&history),
            )
        );
    }

    #[test]
    fn anchors_on_provider_baseline_for_tail_only() {
        let msgs = vec![
            ChatMessage::system("sys"),
            ChatMessage::user("[Context]\nmap"),
            ChatMessage::user("task"),
            ChatMessage::assistant("a"),
        ];
        let rev = surface_revision(&msgs, 0);
        let reading = measure(&TokenMeterInput {
            messages: &msgs,
            provider_baseline: Some(ProviderBaseline {
                input_tokens: 10_000,
                message_count: 3,
                surface_revision: rev,
            }),
            surface_revision: rev,
        });
        assert!(reading.estimated_from_provider);
        let tail_only = estimate_messages_tokens(&msgs[3..]);
        assert_eq!(reading.request_pressure_tokens, 10_000 + tail_only);
        assert!(tail_only < estimate_messages_tokens(&msgs));
    }

    #[test]
    fn omit_dynamic_strips_context_user_only() {
        let msgs = vec![
            ChatMessage::system("s"),
            ChatMessage::user("[Context]\nenv"),
            ChatMessage::user("task"),
            ChatMessage::assistant("a"),
        ];
        let out = omit_dynamic_context_messages(&msgs);
        assert_eq!(out.len(), 3);
        assert!(out.iter().all(|m| !is_dynamic_context_message(&m.content)));
    }

    #[test]
    fn dynamic_revision_stable_when_context_unchanged() {
        let a = vec![
            ChatMessage::system("s"),
            ChatMessage::user("[Context]\nenv"),
            ChatMessage::user("task"),
        ];
        let b = vec![
            ChatMessage::system("s2"),
            ChatMessage::user("[Context]\nenv"),
            ChatMessage::user("task"),
            ChatMessage::assistant("x"),
        ];
        assert_eq!(dynamic_context_revision(&a), dynamic_context_revision(&b));
    }

    #[test]
    fn splits_envelope_layers() {
        let msgs = vec![
            ChatMessage::system("static block"),
            ChatMessage::user("[Context]\ndynamic"),
            ChatMessage::user("do work"),
            ChatMessage::assistant("ok"),
        ];
        let (s, d, h) = split_envelope_layers(&msgs);
        assert!(s > 0);
        assert!(d > 0);
        assert!(h > 0);
    }

    #[test]
    fn ignores_tail_anchor_when_surface_revision_changes() {
        let msgs = vec![
            ChatMessage::system("sys v1"),
            ChatMessage::user("[Context]\nmap"),
            ChatMessage::user("task"),
            ChatMessage::assistant("a"),
        ];
        let reading = measure(&TokenMeterInput {
            messages: &msgs,
            provider_baseline: Some(ProviderBaseline {
                input_tokens: 10_000,
                message_count: 3,
                surface_revision: 111,
            }),
            surface_revision: 222,
        });
        assert!(reading.estimated_from_provider);
        assert_eq!(
            reading.request_pressure_tokens,
            estimate_messages_tokens(&msgs).max(10_000)
        );
    }

    #[test]
    fn pressure_ratio_triggers_compact() {
        let reading = TokenMeterReading {
            request_pressure_tokens: 900,
            estimated_from_provider: false,
            static_prefix_tokens: 100,
            dynamic_context_tokens: 100,
            history_tokens: 700,
            surface_tokens: 900,
            image_tokens: 0,
        };
        let decision = compaction_decision(
            &reading,
            &CompactionThresholds {
                enabled: true,
                compact_at_tokens: 0,
                compact_at_messages: 0,
                compact_pressure_ratio: 0.85,
            },
            5,
            1000,
            false,
            true,
        );
        assert_eq!(
            decision,
            CompactionDecision::Compact {
                force: false,
                reason: CompactionReason::PressureRatio,
            }
        );
    }
}
