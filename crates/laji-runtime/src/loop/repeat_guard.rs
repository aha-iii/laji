//! 同一 (工具名, 参数) 在单个 Run 内反复出现时的熔断。
//!
//! 模型偶尔会在长上下文里对着同一个只读调用原地打转：实测 qwen3.7-plus 把
//! `read_file providers.ts {limit:100, offset:100}` 连发了 10 次（同一个 run 内
//! 单次请求就带着 19 条重复调用）。旧行为是照单全收——引擎不认为有问题，但厂商
//! 网关有「重复工具调用」检测，会直接以 `invalid_parameter_error` 掐断整条流，
//! 而且坏历史已经落库，下一次重试原样重放，run 永远死在同一处，自愈不了。
//!
//! 这里在派发前拦一道：超过阈值就不再执行，回灌一条写明"你已经发过 N 次、结果在
//! 上文"的结果。判断权从厂商手里拿回来，同时给模型一个明确的换路指令。
//!
//! **计数走 run 内独立的 HashMap，不从消息历史里数**。历史侧另有
//! [`crate::compaction::dedupe_repeated_readonly_calls`] 在每轮开头把重复调用折叠成
//! 一条——如果这里也数历史，折叠之后永远数不到阈值，熔断会被自己的兜底悄悄废掉。
//!
//! 阈值取 4 而不是 2：合法场景里「改完再读一遍」很常见（read → patch → read →
//! patch），同一组参数攒到 4 次才开始拦，既不误伤，又远早于网关的容忍上限。

use std::collections::HashMap;

use laji_core::ModelToolCall;

/// 同一调用最多执行几次（含首次）。第 5 次起熔断。
pub const MAX_IDENTICAL_CALLS: usize = 4;

const BLOCKED_TEMPLATE: &str = "Blocked: this exact call (`{name}` with identical arguments) has already run \
{times} times in this run, and every result is in the conversation above. Running it again cannot produce new \
information, and the model gateway rejects requests that keep repeating the same tool call. Do not send it \
again. Instead pick one: work with what the earlier results already showed, read a different file or a \
different line range, use `builtin:grep` / `builtin:glob` to locate what you actually need, or go ahead and \
start editing with `builtin:apply_patch`.";

/// 参数签名：合法 JSON 规范化为紧凑形式，非 JSON 退化为去首尾空白的原文。
///
/// 只比字符串会漏掉 `{"a": 1}` 与 `{"a":1}` 这种同一语义的两种写法；模型重发同一
/// 调用时通常格式一致，但美化过一次就会漏判。
pub(crate) fn signature(call: &ModelToolCall) -> String {
    let canon = serde_json::from_str::<serde_json::Value>(&call.arguments_json)
        .map(|v| v.to_string())
        .unwrap_or_else(|_| call.arguments_json.trim().to_string());
    format!("{}\u{1}{canon}", call.name)
}

/// 记一次调用并返回是否需要熔断。
///
/// 计数在**执行前**递增：被熔断的那次也算一次，否则模型每轮都能再试一次，阈值形同虚设。
pub fn note_and_check(counts: &mut HashMap<String, usize>, call: &ModelToolCall) -> Option<String> {
    let times = counts.entry(signature(call)).or_insert(0);
    *times += 1;
    if *times <= MAX_IDENTICAL_CALLS {
        return None;
    }
    Some(
        BLOCKED_TEMPLATE
            .replace("{name}", &call.name)
            .replace("{times}", &(*times - 1).to_string()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(name: &str, args: &str) -> ModelToolCall {
        ModelToolCall {
            id: "c".into(),
            name: name.into(),
            arguments_json: args.into(),
        }
    }

    #[test]
    fn blocks_only_after_threshold() {
        let args = r#"{"limit": 100, "offset": 100, "path": "a.ts"}"#;
        let mut counts = HashMap::new();
        // 前 MAX 次都必须放行（「改完再读一遍」这类合法重复比想象中常见）。
        for i in 0..MAX_IDENTICAL_CALLS {
            assert!(
                note_and_check(&mut counts, &call("builtin:read_file", args)).is_none(),
                "第 {} 次不该拦",
                i + 1
            );
        }
        let reason = note_and_check(&mut counts, &call("builtin:read_file", args))
            .expect("到达阈值后必须熔断");
        assert!(reason.contains("builtin:read_file"));
        assert!(reason.contains(&MAX_IDENTICAL_CALLS.to_string()));
    }

    #[test]
    fn keeps_blocking_after_threshold() {
        let args = r#"{"path":"a.ts"}"#;
        let mut counts = HashMap::new();
        for _ in 0..MAX_IDENTICAL_CALLS {
            note_and_check(&mut counts, &call("builtin:read_file", args));
        }
        // 被熔断的那次也计数，所以下一次仍然拦——否则模型每轮都能再试一次。
        assert!(note_and_check(&mut counts, &call("builtin:read_file", args)).is_some());
        assert!(note_and_check(&mut counts, &call("builtin:read_file", args)).is_some());
    }

    #[test]
    fn json_formatting_difference_still_matches() {
        let mut counts = HashMap::new();
        let variants = [
            r#"{"path":"a.ts","limit":100}"#,
            r#"{ "path": "a.ts", "limit": 100 }"#,
            r#"{"path":"a.ts","limit":100}"#,
            r#"{ "path": "a.ts", "limit": 100 }"#,
        ];
        for v in variants {
            assert!(note_and_check(&mut counts, &call("builtin:read_file", v)).is_none());
        }
        assert!(note_and_check(
            &mut counts,
            &call("builtin:read_file", r#"{"limit":100,"path":"a.ts"}"#)
        )
        .is_some());
    }

    #[test]
    fn different_arguments_are_not_blocked() {
        let mut counts = HashMap::new();
        for i in 0..8 {
            assert!(note_and_check(
                &mut counts,
                &call("builtin:read_file", &format!(r#"{{"path":"a.ts","offset":{i}}}"#))
            )
            .is_none());
        }
    }
}
