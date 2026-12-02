//! 模型在 AUTO 模式下未调用工具时，宿主自动执行只读探索（read / grep / list_dir），
//! 产生真实 `tool_started` / `tool_finished` 事件而非空时间线。

use std::path::Path;

use laji_context::ContextHints;
use laji_core::ModelToolCall;

use laji_intent::{extract_prompt_paths, extract_search_terms, fallback_grep_terms, truncate_term};

const MAX_READS: usize = 3;
const MAX_GREPS: usize = 3;

/// 从用户 prompt 与 IDE hints 规划一组只读 bootstrap 调用；实现类任务至少返回一条探索。
pub fn plan(user_prompt: &str, hints: &ContextHints, _workspace: &Path) -> Vec<ModelToolCall> {
    let mut calls = Vec::new();
    let mut idx = 0u32;

    for path in extract_prompt_paths(user_prompt)
        .into_iter()
        .take(MAX_READS)
    {
        if calls.len() >= MAX_READS {
            break;
        }
        if calls
            .iter()
            .any(|c: &ModelToolCall| c.arguments_json.contains(&path))
        {
            continue;
        }
        calls.push(read_call(&mut idx, &path));
    }

    for path in hints.explicit_paths.iter().take(MAX_READS) {
        let p = path.trim();
        if p.is_empty() {
            continue;
        }
        calls.push(read_call(&mut idx, p));
    }

    for path in hints.open_files.iter().take(2) {
        let p = path.trim();
        if p.is_empty() || hints.explicit_paths.iter().any(|e| e == p) {
            continue;
        }
        if calls.len() >= MAX_READS {
            break;
        }
        calls.push(read_call(&mut idx, p));
    }

    for term in extract_search_terms(user_prompt)
        .into_iter()
        .take(MAX_GREPS)
    {
        calls.push(grep_call(&mut idx, &term));
    }

    if calls.iter().all(|c| c.name != "builtin:grep") {
        for term in fallback_grep_terms(user_prompt) {
            calls.push(grep_call(&mut idx, &term));
            if calls.len() >= 4 {
                break;
            }
        }
    }

    if calls.is_empty() {
        calls.push(list_dir_call(&mut idx, "."));
        calls.push(grep_call(&mut idx, "export"));
    }

    calls
}

fn read_call(idx: &mut u32, path: &str) -> ModelToolCall {
    let id = format!("host-read-{idx}");
    *idx += 1;
    ModelToolCall {
        id,
        name: "builtin:read_file".into(),
        arguments_json: serde_json::json!({ "path": path }).to_string(),
    }
}

fn list_dir_call(idx: &mut u32, path: &str) -> ModelToolCall {
    let id = format!("host-list-{idx}");
    *idx += 1;
    ModelToolCall {
        id,
        name: "builtin:list_dir".into(),
        arguments_json: serde_json::json!({ "path": path }).to_string(),
    }
}

fn grep_call(idx: &mut u32, pattern: &str) -> ModelToolCall {
    let id = format!("host-grep-{idx}");
    *idx += 1;
    let pattern = truncate_term(pattern);
    ModelToolCall {
        id,
        name: "builtin:grep".into(),
        arguments_json: serde_json::json!({
            "pattern": pattern,
            "max_results": 25
        })
        .to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_reads_paths_from_user_prompt() {
        let prompt = "读取 webview/src/components/FileChangeCard.tsx 与 webview/src/ui-styles.css";
        let calls = plan(prompt, &ContextHints::default(), Path::new("/tmp"));
        assert!(
            calls.iter().any(|c| {
                c.name == "builtin:read_file" && c.arguments_json.contains("FileChangeCard.tsx")
            }),
            "{calls:?}"
        );
    }

    #[test]
    fn plan_reads_explicit_and_greps_identifiers() {
        let hints = ContextHints {
            explicit_paths: vec!["src/main.rs".into()],
            ..Default::default()
        };
        let calls = plan("Fix ToolOutputDelta in loop.rs", &hints, Path::new("/tmp"));
        assert!(calls.iter().any(|c| c.name == "builtin:read_file"));
        assert!(calls
            .iter()
            .any(|c| c.name == "builtin:grep" && c.arguments_json.contains("ToolOutputDelta")));
    }

    #[test]
    fn plan_chinese_export_subgrid_prompt() {
        let calls = plan(
            "帮我写个功能，导出子网格的数据",
            &ContextHints::default(),
            Path::new("/tmp"),
        );
        assert!(calls.iter().any(|c| c.name == "builtin:grep"));
        assert!(
            calls.iter().any(|c| {
                c.name == "builtin:grep"
                    && (c.arguments_json.contains("子网格") || c.arguments_json.contains("导出"))
            }),
            "{calls:?}"
        );
        assert!(
            !calls
                .iter()
                .any(|c| c.arguments_json.contains("帮我写个功能")),
            "must not grep full user sentence: {calls:?}"
        );
    }

    #[test]
    fn plan_pinglose_api_prompt() {
        let calls = plan(
            "帮我加个功能，写个接口，/pinglose接口，返回报错",
            &ContextHints::default(),
            Path::new("/tmp"),
        );
        assert!(
            calls.iter().any(|c| {
                c.name == "builtin:grep"
                    && (c.arguments_json.contains("pinglose") || c.arguments_json.contains("接口"))
            }),
            "{calls:?}"
        );
        assert!(
            !calls
                .iter()
                .any(|c| c.arguments_json.contains("帮我加个功能")),
            "{calls:?}"
        );
    }
}
