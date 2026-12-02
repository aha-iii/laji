//! 项目记忆与全局记忆：人可读的 Markdown 列表文件。
//!
//! | 文件 | 路径 | 写入方 | 读取方 |
//! |------|------|--------|--------|
//! | 项目记忆 | `<workspace>/.laji/memory.md` | `builtin:remember`、CLI `memory edit` | 上下文引擎（L0 规则之后） |
//! | 全局记忆 | `data_dir()/memory.md` | 仅 CLI `memory edit --global` | 上下文引擎（同上，项目记忆之后） |
//!
//! 格式：每条一行 `- [YYYY-MM-DD] note`。`append_note` 按 note 正文去重（忽略日期），
//! 文件超过 [`MEMORY_MAX_BYTES`] 时拒绝追加——由模型 / 用户先精简，而不是静默丢弃旧条目。
//! 写入方只有显式的用户确认路径：模型 `remember`、CLI `memory edit`、settings 面板。
//! Run 终态**不再**把 session 摘要追加为记忆行（见 `docs/design/memory-architecture-review.md` §4 L1）：
//! 末条助手原文属于会话正文，只进情景层。

use std::path::{Path, PathBuf};

use crate::error::{AgentError, AgentResult};

/// 工作区内的记忆目录与文件名；`.laji/` 不进入索引与 `list_dir` / `glob` 遍历。
pub const MEMORY_DIR: &str = crate::workspace_agent::DIR;
pub const MEMORY_FILE: &str = "memory.md";

/// 记忆文件上限（字节）。超过后 `append_note` 返回错误，提示先精简。
pub const MEMORY_MAX_BYTES: usize = 64 * 1024;

/// 单条 note 上限（字节）：记忆是要点，不是文档；长文本应写进 AGENTS.md。
pub const NOTE_MAX_BYTES: usize = 1024;

/// Run 收尾 / 故障播报的文本形态：它们属于 Loop 的预算与错误通知，不是事实。
///
/// 这里是**单一口径**，两处共用：
/// 1. `laji-memory::admission` 的写入准入（阻断噪声进入长期记忆）；
/// 2. `session_digest` 的摘要抽取（不把 `(stopped: …)` 当成助手的「结论」）。
///
/// 改这个列表等于同时改两处行为，这是故意的。
pub const RUNTIME_NOISE_MARKERS: &[&str] = &[
    "(stopped:",
    "wall clock budget",
    "budget reached",
    "empty response",
];

/// `text` 是否命中运行噪声形态（大小写不敏感）。
pub fn is_runtime_noise(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    RUNTIME_NOISE_MARKERS
        .iter()
        .any(|marker| lower.contains(marker))
}

pub fn project_memory_path(workspace: &Path) -> PathBuf {
    workspace.join(MEMORY_DIR).join(MEMORY_FILE)
}

pub fn global_memory_path() -> PathBuf {
    crate::config::data_dir().join(MEMORY_FILE)
}

/// 读取记忆文件；不存在或空白返回 `None`，其它 IO 错误向上传播。
pub fn read_memory(path: &Path) -> AgentResult<Option<String>> {
    match std::fs::read_to_string(path) {
        Ok(s) if s.trim().is_empty() => Ok(None),
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(AgentError::Other(format!("read {}: {e}", path.display()))),
    }
}

/// `append_note` 的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppendOutcome {
    /// 已追加为新行；`total_bytes` 为写入后的文件大小。
    Appended { total_bytes: usize },
    /// 正文（忽略日期与首尾空白）已存在，文件未改动。
    Duplicate,
}

/// 追加一条 `- [date] note`。`date` 由调用方给出（`YYYY-MM-DD`），便于测试与离线复现。
///
/// 失败条件：note 为空 / 含换行 / 超过 [`NOTE_MAX_BYTES`]；文件已达 [`MEMORY_MAX_BYTES`]。
pub fn append_note(path: &Path, note: &str, date: &str) -> AgentResult<AppendOutcome> {
    let note = note.trim();
    if note.is_empty() {
        return Err(AgentError::Tool("note must not be empty".into()));
    }
    if note.contains('\n') || note.contains('\r') {
        return Err(AgentError::Tool(
            "note must be a single line; call remember once per fact".into(),
        ));
    }
    if note.len() > NOTE_MAX_BYTES {
        return Err(AgentError::Tool(format!(
            "note is {} bytes; limit is {NOTE_MAX_BYTES}. Keep memory entries short",
            note.len()
        )));
    }
    let existing = read_memory(path)?.unwrap_or_default();
    if existing.lines().any(|l| note_body(l) == Some(note)) {
        return Ok(AppendOutcome::Duplicate);
    }
    let line = format!("- [{date}] {note}\n");
    let total = existing.len() + line.len();
    if total > MEMORY_MAX_BYTES {
        return Err(AgentError::Tool(format!(
            "memory file {} is {} bytes; adding this note would exceed the {MEMORY_MAX_BYTES}-byte limit. \
             Condense or remove outdated entries first (the file is plain Markdown)",
            path.display(),
            existing.len()
        )));
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AgentError::Other(format!("create {}: {e}", parent.display())))?;
    }
    let mut content = existing;
    if !content.is_empty() && !content.ends_with('\n') {
        content.push('\n');
    }
    content.push_str(&line);
    std::fs::write(path, content)
        .map_err(|e| AgentError::Other(format!("write {}: {e}", path.display())))?;
    Ok(AppendOutcome::Appended { total_bytes: total })
}

/// 清空记忆文件（删除）；不存在视为成功。
pub fn clear_memory(path: &Path) -> AgentResult<()> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(AgentError::Other(format!("remove {}: {e}", path.display()))),
    }
}

/// `- [2026-09-03] text` → `text`；不是列表行返回 None。手写的 `- text`（无日期）也按正文比较。
fn note_body(line: &str) -> Option<&str> {
    let rest = line.trim().strip_prefix("- ")?;
    let rest = rest.trim_start();
    let body = if rest.starts_with('[') {
        match rest.find(']') {
            Some(end) => rest[end + 1..].trim(),
            None => rest,
        }
    } else {
        rest
    };
    Some(body)
}

/// 今天的 `YYYY-MM-DD`（UTC）；不引入 chrono，civil 转换按 Howard Hinnant 的算法。
pub fn today_utc() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn append_dedupes_and_formats() {
        let tmp = tempfile::tempdir().unwrap();
        let p = project_memory_path(tmp.path());
        assert_eq!(read_memory(&p).unwrap(), None);
        let out = append_note(&p, "use rg not grep", "2026-09-03").unwrap();
        assert!(matches!(out, AppendOutcome::Appended { .. }));
        assert_eq!(
            append_note(&p, "  use rg not grep ", "2026-09-04").unwrap(),
            AppendOutcome::Duplicate
        );
        append_note(&p, "tests live in tests/", "2026-09-04").unwrap();
        let text = read_memory(&p).unwrap().unwrap();
        assert_eq!(
            text,
            "- [2026-09-03] use rg not grep\n- [2026-09-04] tests live in tests/\n"
        );
    }

    #[test]
    fn rejects_bad_notes_and_full_file() {
        let tmp = tempfile::tempdir().unwrap();
        let p = project_memory_path(tmp.path());
        assert!(append_note(&p, "", "2026-01-01").is_err());
        assert!(append_note(&p, "a\nb", "2026-01-01").is_err());
        assert!(append_note(&p, &"x".repeat(NOTE_MAX_BYTES + 1), "2026-01-01").is_err());
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(
            &p,
            "- [2026-01-01] ".to_string() + &"y".repeat(MEMORY_MAX_BYTES),
        )
        .unwrap();
        let err = append_note(&p, "one more", "2026-01-02").unwrap_err();
        assert!(err.to_string().contains("exceed"), "{err}");
        clear_memory(&p).unwrap();
        assert_eq!(read_memory(&p).unwrap(), None);
        clear_memory(&p).unwrap();
    }

    #[test]
    fn today_is_iso_date() {
        let d = today_utc();
        assert_eq!(d.len(), 10);
        assert_eq!(&d[4..5], "-");
        assert!(d.starts_with("20"));
    }
}
