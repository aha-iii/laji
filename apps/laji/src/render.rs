//! 终端渲染工具：状态名、参数摘要、截断、文件变更行。无业务逻辑。

use laji_protocol::v1::{ApprovalMode, FileChange, FileChangeKind, ModelSpec, RunStatus};

/// `RunSummary.approval_mode` 的短名；与 `config.toml [permissions].mode` 取值一致。
pub fn approval_mode_name(m: ApprovalMode) -> &'static str {
    match m {
        ApprovalMode::Ask => "ask",
        ApprovalMode::Auto => "auto",
        ApprovalMode::ReadOnly => "read_only",
        ApprovalMode::Plan => "plan",
        ApprovalMode::Debug => "debug",
        ApprovalMode::Unspecified => "-",
    }
}

/// `RunSummary.kind` 的短名。
pub fn run_kind_name(k: laji_protocol::v1::RunKind) -> &'static str {
    match k {
        laji_protocol::v1::RunKind::Root => "root",
        laji_protocol::v1::RunKind::Subagent => "subagent",
    }
}

/// `provider/model_id` 或 `profile:name`；旧 daemon 不回传 model 时为 `-`。
pub fn model_label(m: Option<&ModelSpec>) -> String {
    match m {
        Some(m) if !m.profile.is_empty() => {
            if !m.model_id.is_empty() {
                let base = if m.provider.is_empty() {
                    m.model_id.clone()
                } else {
                    format!("{}/{}", m.provider, m.model_id)
                };
                format!("{base} ({})", m.profile)
            } else {
                format!("profile:{}", m.profile)
            }
        }
        Some(m) if !m.model_id.is_empty() => {
            if m.provider.is_empty() {
                m.model_id.clone()
            } else {
                format!("{}/{}", m.provider, m.model_id)
            }
        }
        _ => "-".to_string(),
    }
}

pub fn status_name(s: RunStatus) -> &'static str {
    match s {
        RunStatus::Unspecified => "unknown",
        RunStatus::Created => "created",
        RunStatus::Executing => "executing",
        RunStatus::AwaitingApproval => "awaiting",
        RunStatus::Completed => "completed",
        RunStatus::Failed => "failed",
        RunStatus::Cancelled => "cancelled",
    }
}

/// 把 CLI 顶层错误渲染成一行可读文本。
///
/// `tonic::Status` 的 `Display` 会带 `details` / `MetadataMap` 调试信息，对终端用户是噪音；
/// 这里只保留 gRPC code（小写、下划线）与 daemon 给出的 message。连接失败单独提示 daemon 未启动。
pub fn describe_error(e: &(dyn std::error::Error + 'static)) -> String {
    if let Some(status) = e.downcast_ref::<tonic::Status>() {
        let code = format!("{:?}", status.code())
            .chars()
            .fold(String::new(), |mut acc, c| {
                if c.is_uppercase() && !acc.is_empty() {
                    acc.push('_');
                }
                acc.push(c.to_ascii_lowercase());
                acc
            });
        return match status.code() {
            tonic::Code::Unavailable => format!(
                "{code}: {} (is the daemon running? try `laji daemon start`)",
                status.message()
            ),
            _ => format!("{code}: {}", status.message()),
        };
    }
    if let Some(t) = e.downcast_ref::<tonic::transport::Error>() {
        return format!("cannot reach daemon: {t} (try `laji daemon start`)");
    }
    e.to_string()
}

/// 单行截断，超出以 `…` 结尾。
pub fn truncate(s: &str, max_chars: usize) -> String {
    let single_line = s.replace('\n', " ");
    if single_line.chars().count() <= max_chars {
        return single_line;
    }
    let mut out: String = single_line.chars().take(max_chars).collect();
    out.push('…');
    out
}

/// 把工具参数渲染成人能快速读懂的一行：shell 显示命令，文件类显示路径，其它显示紧凑 JSON。
pub fn summarize_args(tool_name: &str, arguments_json: &str) -> String {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(arguments_json) else {
        return truncate(arguments_json, 160);
    };
    let field = |k: &str| v.get(k).and_then(|x| x.as_str()).map(str::to_string);
    match tool_name {
        "builtin:run_terminal" => field("command").unwrap_or_default(),
        "builtin:read_file"
        | "builtin:write_file"
        | "builtin:apply_patch"
        | "builtin:list_dir"
        | "builtin:delete_file" => {
            let mut s = field("path").unwrap_or_else(|| ".".into());
            if let Some(n) = v.get("hunks").and_then(|h| h.as_array()).map(|h| h.len()) {
                s.push_str(&format!(" ({n} hunks)"));
            }
            s
        }
        "builtin:rename_file" => format!(
            "{} -> {}",
            field("from").unwrap_or_default(),
            field("to").unwrap_or_default()
        ),
        "builtin:edit_files" => {
            let ops = v
                .get("ops")
                .and_then(|o| o.as_array())
                .cloned()
                .unwrap_or_default();
            let mut parts: Vec<String> = ops
                .iter()
                .map(|op| {
                    let g = |k: &str| op.get(k).and_then(|x| x.as_str()).unwrap_or("?");
                    match g("op") {
                        "rename" => format!("rename {} -> {}", g("from"), g("to")),
                        kind => format!("{kind} {}", g("path")),
                    }
                })
                .collect();
            // 超过 5 个 op 只列前 5 个，避免一行过长；完整清单在 diff 预览里。
            let total = parts.len();
            parts.truncate(5);
            let mut s = parts.join(", ");
            if total > 5 {
                s.push_str(&format!(" … ({total} ops)"));
            }
            s
        }
        "builtin:grep" | "builtin:glob" => {
            let mut s = field("pattern").unwrap_or_default();
            if let Some(g) = field("glob") {
                s.push_str(&format!("  glob={g}"));
            }
            if let Some(p) = field("path") {
                s.push_str(&format!("  in {p}"));
            }
            s
        }
        _ => truncate(&v.to_string(), 160),
    }
}

/// `git status --short` 风格的一行：`M src/a.rs (+3 -1)` / `R old -> new`。
pub fn file_change_line(c: &FileChange) -> String {
    let kind = FileChangeKind::try_from(c.kind).unwrap_or(FileChangeKind::Unspecified);
    let mark = match kind {
        FileChangeKind::Created => "A",
        FileChangeKind::Modified => "M",
        FileChangeKind::Deleted => "D",
        FileChangeKind::Renamed => "R",
        FileChangeKind::Unspecified => "?",
    };
    let path = if kind == FileChangeKind::Renamed && !c.previous_path.is_empty() {
        format!("{} -> {}", c.previous_path, c.path)
    } else {
        c.path.clone()
    };
    if c.added_lines == 0 && c.removed_lines == 0 {
        format!("{mark} {path}")
    } else {
        format!("{mark} {path} (+{} -{})", c.added_lines, c.removed_lines)
    }
}

/// 多行文本缩进两格，最多 `max_lines` 行。
pub fn indent_block(text: &str, max_lines: usize) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let mut out: Vec<String> = lines
        .iter()
        .take(max_lines)
        .map(|l| format!("    {l}"))
        .collect();
    if lines.len() > max_lines {
        out.push(format!("    … ({} more lines)", lines.len() - max_lines));
    }
    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summarize_shell_and_patch() {
        assert_eq!(
            summarize_args("builtin:run_terminal", r#"{"command":"cargo test"}"#),
            "cargo test"
        );
        assert_eq!(
            summarize_args(
                "builtin:apply_patch",
                r#"{"path":"a.rs","hunks":[{"old":"x","new":"y"}]}"#
            ),
            "a.rs (1 hunks)"
        );
        assert_eq!(
            summarize_args(
                "builtin:edit_files",
                r#"{"ops":[{"op":"replace","path":"a.rs","hunks":[]},{"op":"rename","from":"b","to":"c"}]}"#
            ),
            "replace a.rs, rename b -> c"
        );
    }

    #[test]
    fn file_change_lines() {
        let c = FileChange {
            path: "src/new.rs".into(),
            kind: FileChangeKind::Renamed as i32,
            added_lines: 0,
            removed_lines: 0,
            previous_path: "src/old.rs".into(),
        };
        assert_eq!(file_change_line(&c), "R src/old.rs -> src/new.rs");
        let c = FileChange {
            path: "a.rs".into(),
            kind: FileChangeKind::Modified as i32,
            added_lines: 3,
            removed_lines: 1,
            previous_path: String::new(),
        };
        assert_eq!(file_change_line(&c), "M a.rs (+3 -1)");
    }
}
