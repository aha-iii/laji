//! 从 Run 元数据与消息历史**确定性**构建 session 摘要（Run 终态 hot path，无 LLM）。
//!
//! 边界（重要）：本模块只负责**情景层**——摘要表 + `commit_session_episode`。
//! 情景 episode 的正文带一句结论（`conclusion` / `outcome_excerpt` 首句，均为
//! `extract_conclusion` 收敛过的整句），**永不被当作语义事实写入长期记忆**；
//! 语义记忆只能由 `builtin:remember`（用户确认）或过准入的 extract 写入。
//! 理由与现场数据见 `docs/design/memory-architecture-review.md` §4（L1）。
//!
//! `conclusion` 的准入本应由语义记忆（laji-memory）负责，但 laji-core 不能依赖 laji-memory
//! （会形成 cargo 依赖环）；因此准入规则留在 runtime 侧，本模块只做「单行 + 长度上限」的形状兜底。

use std::path::Path;

use crate::domain::message::{ChatMessage, Role};
use crate::domain::run::{RunKind, RunRecord, RunStatus};
use crate::domain::session_episode::SessionEpisodeCommit;
use crate::domain::session_memory::WorkspaceSessionSummary;
use crate::error::{AgentError, AgentResult};
use crate::memory::is_runtime_noise;
use crate::ports::checkpoint::FileChange;
use crate::MemoryStore;
use crate::SessionStore;
use tracing::debug;

const TITLE_CHARS: usize = 80;
/// 单轮结论的字符上限：只在「没有 `**结论**` 标记」的回退路径上生效，且必须整句收尾。
const TURN_CONCLUSION_MAX_CHARS: usize = 400;
/// 本会话累计结论的总长上限（字符）。超限时**丢最旧的整条**，不截断最新的。
const SESSION_CONCLUSION_MAX_CHARS: usize = 1500;
/// 短于该长度的助手正文视为状态桩（纯数字 / 单字播报），整轮不进结论。
const MIN_CONCLUSION_BODY_CHARS: usize = 8;
/// 结句标点：回退抽取只在这里收尾，宁可少取也不截半句。
const SENTENCE_END: &[char] = &['。', '！', '？', '；', '.', '!', '?', ';'];
/// 不允许作为结论结尾的字符：半句、悬空冒号、半个 markdown 表格行。
const BAD_TAIL: &[char] = &['|', '、', '：', ':', '…', '，', ','];
/// `conclusion` 单行落库的长度上限（字节）。超限**不截断**，直接落 `None`。
const CONCLUSION_MAX_CHARS: usize = 1024;
/// `coverage_json` 为空数组（本轮无改动文件）时写入的说明。
const NO_FILE_CHANGES_NOTE: &str = "no file changes recorded for this turn";
/// 情景 episode 正文里「上次聊到哪」那句的字符上限。
const EPISODE_GIST_MAX_CHARS: usize = 200;

/// 沿 `parent_run_id` 向上 walk 到 session 根 Run id。
pub fn resolve_session_root(run_id: &str, store: &dyn SessionStore) -> AgentResult<String> {
    let mut id = run_id.to_string();
    let mut guard = 0u32;
    loop {
        guard += 1;
        if guard > 512 {
            return Err(AgentError::Other("parent_run_id chain too deep".into()));
        }
        let run = store.get_run(&id)?;
        match run.parent_run_id.as_deref() {
            None => return Ok(id),
            Some(p) => id = p.to_string(),
        }
    }
}

/// 构建 session 摘要；仅 Root Run 写入，Subagent 返回 `None`。
pub fn build_session_summary(
    store: &dyn SessionStore,
    run_id: &str,
    status: RunStatus,
    files_changed: &[FileChange],
    updated_at_ms: i64,
) -> AgentResult<Option<WorkspaceSessionSummary>> {
    let run = store.get_run(run_id)?;
    if run.kind != RunKind::Root {
        return Ok(None);
    }
    let session_root = resolve_session_root(run_id, store)?;
    let root_run = store.get_run(&session_root)?;
    let title = session_title(&root_run.user_prompt);
    let turn_count = count_session_turns(store, &session_root)?;
    let files: Vec<String> = files_changed
        .iter()
        .map(|c| c.path.clone())
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect();
    let outcome_excerpt = session_conclusion(store, &session_root, run_id)?;
    let coverage_json = coverage_json(&files);
    let coverage_note = coverage_note(&coverage_json);
    let title_discriminator = title_discriminator(turn_count, &files);
    Ok(Some(WorkspaceSessionSummary {
        session_root_run_id: session_root,
        workspace_root: run.workspace_root.to_string_lossy().into_owned(),
        latest_run_id: run_id.to_string(),
        title,
        status,
        files_changed: files,
        outcome_excerpt,
        turn_count,
        updated_at_ms,
        // 语义结论的准入在 runtime 侧（见模块文档），这里恒为 `None`。
        conclusion: None,
        coverage_json: Some(coverage_json),
        coverage_note,
        title_discriminator: Some(title_discriminator),
    }))
}

/// Run 终态后 upsert 情景摘要，并把情景交给存储后端（`commit_session_episode`）。
///
/// `auto_remember` 现在的含义**只是“是否 upsert 情景摘要表”**（对应配置键
/// `[context].session_memory_auto_remember`）。它不再表示「把摘要一行写进 `.laji/memory.md`」。
///
/// 返回值恒为 `Ok(None)`，保留签名以平滑迁移调用方与 `MemoryWritten` 事件接线。
pub fn persist_session_summary(
    store: &dyn SessionStore,
    memory: Option<&dyn MemoryStore>,
    workspace: &Path,
    run_id: &str,
    status: RunStatus,
    files_changed: &[FileChange],
    updated_at_ms: i64,
    auto_remember: bool,
    conclusion: Option<String>,
) -> AgentResult<Option<String>> {
    let Some(mut summary) =
        build_session_summary(store, run_id, status, files_changed, updated_at_ms)?
    else {
        return Ok(None);
    };
    summary.conclusion =
        admit_conclusion(conclusion).or_else(|| fallback_conclusion(&summary.outcome_excerpt));
    if auto_remember {
        store.upsert_workspace_session_summary(&summary)?;
    }
    if let Some(mem) = memory {
        let ws_id = crate::workspace::workspace_key(workspace);
        let narrative = session_narrative(&summary);
        mem.commit_session_episode(&SessionEpisodeCommit {
            workspace_id: ws_id,
            session_root_run_id: summary.session_root_run_id.clone(),
            updated_at_ms,
            title: summary.title.clone(),
            narrative,
            files_changed: summary.files_changed.clone(),
            outcome_excerpt: summary.outcome_excerpt.clone(),
            // 恒为 `None`：语义记忆不接受会话正文（§4.2 的“永不写入语义”）。
            digest_line: None,
            coverage: summary.files_changed.iter().map(|path| crate::SessionCoverageRef {
                path: path.replace('\\', "/"),
                start_line: 1,
                end_line: u32::MAX,
            }).collect(),
        })?;
    }
    Ok(None)
}

/// 情景 episode 的正文：元数据 + 一句「上次聊到哪」。
///
/// 只拼结论句：`conclusion` 与 `outcome_excerpt` 都出自 [`extract_conclusion`]（整句收尾），
/// 不是会话原文。episode 要能被 recall 命中，也要能读出一件事。
fn session_narrative(summary: &WorkspaceSessionSummary) -> String {
    let mut out = format!(
        "status={:?} turns={} files={}",
        summary.status,
        summary.turn_count,
        summary.files_changed.len()
    );
    if let Some(gist) = session_gist(summary) {
        out.push_str(" · ");
        out.push_str(&gist);
    }
    out
}

/// 一句「上次聊到哪」：`conclusion` 优先，其次 `outcome_excerpt` 的首句。
fn session_gist(summary: &WorkspaceSessionSummary) -> Option<String> {
    let text = summary
        .conclusion
        .as_deref()
        .or_else(|| summary.outcome_excerpt.lines().next())?
        .trim()
        .replace('\n', " ");
    if text.is_empty() {
        return None;
    }
    Some(truncate_chars(&text, EPISODE_GIST_MAX_CHARS))
}

/// 外部没给结论时的兜底：`outcome_excerpt` 本身就是 [`extract_conclusion`] 收敛过的整句，
/// 再走一次同一抽取即可，不额外引入未收敛的会话原文。
fn fallback_conclusion(excerpt: &str) -> Option<String> {
    admit_conclusion(extract_conclusion(excerpt))
}

/// 标题判别串：`· #<turn_count> <首个改动文件 basename>`；无改动时只有轮次。
///
/// 用于会话列表里区分「标题相同但属于不同轮次/改动文件」的摘要。
fn title_discriminator(turn_count: u32, files: &[String]) -> String {
    match files.first() {
        Some(first) => {
            let base = Path::new(first)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| first.clone());
            format!("· #{} {}", turn_count, base)
        }
        None => format!("· #{}", turn_count),
    }
}

/// `files_changed` 的 JSON 数组字符串；无改动时为 `"[]"`。
fn coverage_json(files: &[String]) -> String {
    serde_json::to_string(files).unwrap_or_else(|_| "[]".to_string())
}

/// `coverage_json` 为空数组时的说明；否则 `None`。
fn coverage_note(coverage_json: &str) -> Option<String> {
    if coverage_json == "[]" {
        Some(NO_FILE_CHANGES_NOTE.to_string())
    } else {
        None
    }
}

/// `conclusion` 形状准入：仅「单行且长度 ≤ [`CONCLUSION_MAX_CHARS`]」才落库。
///
/// 语义记忆的完整准入在 runtime 侧（laji-core 不能依赖 laji-memory，会成环）；
/// 这里只做基本形状兜底。超限或含换行时**不截断**，落 `None` 并留 debug 日志。
fn admit_conclusion(conclusion: Option<String>) -> Option<String> {
    let text = conclusion?;
    if text.contains('\n') || text.len() > CONCLUSION_MAX_CHARS {
        debug!(
            len = text.len(),
            "session conclusion rejected: not single line or over length"
        );
        return None;
    }
    Some(text)
}

fn count_session_turns(store: &dyn SessionStore, session_root: &str) -> AgentResult<u32> {
    let workspace = store.get_run(session_root)?.workspace_root;
    let ws = workspace.to_string_lossy();
    let runs = store.list_runs(500, false)?;
    let mut count = 0u32;
    for r in runs {
        if r.workspace_root.to_string_lossy() != ws {
            continue;
        }
        if r.kind != RunKind::Root {
            continue;
        }
        let root = resolve_session_root(&r.run_id, store)?;
        if root == session_root {
            count += 1;
        }
    }
    Ok(count.max(1))
}

/// 末条助手正文（**不截断**），跳过运行噪声与无内容桩。
///
/// 跳过命中运行噪声的助手消息（`(stopped: …)`、空响应播报等）：它们是 Loop 的收尾通知，
/// 不是本轮结论。旧实现把它们当成 outcome 写进情景表，于是会话列表里大量出现
/// `(stopped: wall clock budget …)`（见 `docs/design/memory-architecture-review.md` §4 L1 的实测）。
///
/// 这里不再截断：结论段常出现在较长前言之后，硬截 280 字会把 `**结论**` 一起切掉；
/// 长度收敛改由 [`extract_conclusion`] 在整句边界完成。
fn excerpt_from_messages(messages: &[ChatMessage]) -> AgentResult<String> {
    Ok(last_assistant_body(messages)
        .unwrap_or_default()
        .to_string())
}

fn last_assistant_body(messages: &[ChatMessage]) -> Option<&str> {
    messages.iter().rev().find_map(|msg| {
        let text = msg.content.trim();
        let usable = msg.role == Role::Assistant
            && !text.is_empty()
            && !is_runtime_noise(text)
            && !is_trivial_body(text);
        usable.then_some(text)
    })
}

/// 纯数字 / 过短正文：状态播报而非结论。
fn is_trivial_body(text: &str) -> bool {
    let t = text.trim();
    t.chars().count() < MIN_CONCLUSION_BODY_CHARS || !t.chars().any(char::is_alphabetic)
}

/// 本会话累计结论：按时间顺序拼接各 Root Run 的助手结论段。
///
/// 旧的 `last_assistant_excerpt` 只取**本轮**末条正文头部 280 字，而每次 Root Run 终态都
/// upsert 同一行摘要，结果是「同一会话的多次结论互相覆盖，只剩最后一轮的头 280 字」；
/// 实测 8 条记录里 6 条被切在 markdown 表格中间。这里改为跨轮累计：终态只决定落库时机，
/// 不决定内容。
///
/// 返回空串表示本会话没有任何可用的结论（调用方据此不写 note）。
pub fn session_conclusion(
    store: &dyn SessionStore,
    session_root: &str,
    run_id: &str,
) -> AgentResult<String> {
    let runs = session_root_runs(store, session_root, run_id)?;
    let mut unique: Vec<String> = Vec::new();
    for run in runs {
        let messages = store.load_messages(&run.run_id)?;
        let body = excerpt_from_messages(&messages)?;
        if body.is_empty() {
            continue;
        }
        // 命运行噪声/无内容桩的轮次整轮跳过，不进入结论。
        let Some(segment) = extract_conclusion(&body) else {
            continue;
        };
        if !unique.contains(&segment) {
            unique.push(segment);
        }
    }
    Ok(join_recent_conclusions(unique))
}

/// 会话内全部 Root Run，按时间升序；`current_run_id` 不在最近窗口内时也补进来。
///
/// 与 [`count_session_turns`] 同口径（同 workspace + 同 session root），不另造一套解析。
fn session_root_runs(
    store: &dyn SessionStore,
    session_root: &str,
    current_run_id: &str,
) -> AgentResult<Vec<RunRecord>> {
    let workspace = store.get_run(session_root)?.workspace_root;
    let ws = workspace.to_string_lossy();
    let mut runs: Vec<RunRecord> = Vec::new();
    for run in store.list_runs(500, false)? {
        if run.workspace_root.to_string_lossy() != ws {
            continue;
        }
        if run.kind != RunKind::Root {
            continue;
        }
        if resolve_session_root(&run.run_id, store)? != session_root {
            continue;
        }
        runs.push(run);
    }
    if !runs.iter().any(|r| r.run_id == current_run_id) {
        let current = store.get_run(current_run_id)?;
        if resolve_session_root(current_run_id, store)? == session_root {
            runs.push(current);
        }
    }
    runs.sort_by_key(|r| r.created_at_ms);
    runs.dedup_by(|a, b| a.run_id == b.run_id);
    Ok(runs)
}

/// 拼接最近若干条结论：超总长上限时从最旧**整条**丢弃，最新一条永远保留。
fn join_recent_conclusions(segments: Vec<String>) -> String {
    let mut kept: Vec<String> = Vec::new();
    let mut total = 0usize;
    for segment in segments.iter().rev() {
        let cost = segment.chars().count() + usize::from(!kept.is_empty());
        if !kept.is_empty() && total + cost > SESSION_CONCLUSION_MAX_CHARS {
            break;
        }
        total += cost;
        kept.push(segment.clone());
    }
    kept.reverse();
    kept.join("\n")
}

/// 从一轮助手正文里抽出「结论段」；抽不出整句时返回 `None`（宁可少取）。
fn extract_conclusion(body: &str) -> Option<String> {
    if let Some(marked) = marked_conclusion(body) {
        if let Some(text) = sentence_prefix(&prose_lines(&marked)) {
            return Some(text);
        }
    }
    sentence_prefix(&prose_lines(body))
}

/// 命中 `**结论**` / `**结论：**` / `## 结论` / `# 结论` 时，取标记后的那一段原始文本。
///
/// 保留换行而不直接拼成一行：标记段后面紧跟 markdown 表格时，逐行拼接会把 `| … |`
/// 与路径里的 `.` 混进同一个「整句」，只能交由 `prose_lines` 逐行剔除表格行。
fn marked_conclusion(body: &str) -> Option<String> {
    let lines: Vec<&str> = body.lines().collect();
    let start = lines
        .iter()
        .position(|line| strip_conclusion_marker(line).is_some())?;
    let mut out = String::new();
    for (idx, line) in lines.iter().enumerate().skip(start) {
        let text = if idx == start {
            strip_conclusion_marker(line).unwrap_or("")
        } else {
            let t = line.trim();
            if t.is_empty() || t.starts_with('#') || strip_conclusion_marker(line).is_some() {
                break;
            }
            t
        };
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(text);
    }
    Some(out)
}

/// 去掉行首的结论标记（含 `#` 标题符、加粗星号与冒号），返回标记后的正文。
fn strip_conclusion_marker(line: &str) -> Option<&str> {
    let mut t = line.trim_start();
    while let Some(rest) = t.strip_prefix('#') {
        t = rest.trim_start();
    }
    t = t.trim_start_matches('*');
    let rest = t.strip_prefix("结论")?;
    let rest =
        rest.trim_start_matches(|c: char| c == '*' || c == '：' || c == ':' || c.is_whitespace());
    Some(rest)
}

/// 去掉表格行 / 标题行 / 分隔线 / 代码块后的散文正文。
///
/// 实测教训：把 markdown 表格全文硬截到 280 字，用户看到的是 `| 改动 …` 这种半行；
/// 这里先把表格整行剔除，再在整句边界收尾。
fn prose_lines(body: &str) -> String {
    let mut out = String::new();
    let mut in_code = false;
    for line in body.lines() {
        let t = line.trim();
        if t.starts_with("```") {
            in_code = !in_code;
            continue;
        }
        if in_code || !is_prose_line(t) {
            continue;
        }
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(t);
    }
    out
}

/// 是否是可进结论的散文行：空行、表格行、标题行、分隔线都不算。
///
/// 标记路径与回退路径共用这一判定，两条路才不会出现「一边剔表格、一边漏表格」的不对称。
fn is_prose_line(t: &str) -> bool {
    !t.is_empty() && !t.starts_with('|') && !t.starts_with('#') && !t.starts_with("---")
}

/// 取最长且以整句收尾的前缀；预算内没有完整句子就返回 `None`。
fn sentence_prefix(text: &str) -> Option<String> {
    let normalized = normalize_ws(text);
    let chars: Vec<char> = normalized.chars().collect();
    if chars.is_empty() {
        return None;
    }
    let budget = TURN_CONCLUSION_MAX_CHARS.min(chars.len());
    let cut: String = chars[..budget].iter().collect();
    let trimmed = cut.trim();
    if let Some((idx, end)) = last_sentence_end(trimmed) {
        return clean_tail(&trimmed[..idx + end]);
    }
    if budget == chars.len() {
        return clean_tail(trimmed);
    }
    None
}

/// 末尾若是悬空标点（`|`、`、`、`：`、`…`）则回退到前一个句末，回退不动就放弃。
fn clean_tail(text: &str) -> Option<String> {
    let mut t = text.trim();
    if let Some(last) = t.chars().last() {
        if BAD_TAIL.contains(&last) {
            let head = &t[..t.len() - last.len_utf8()];
            let (idx, end) = last_sentence_end(head)?;
            t = head[..idx + end].trim();
        }
    }
    if t.chars().count() < MIN_CONCLUSION_BODY_CHARS {
        return None;
    }
    Some(t.to_string())
}

/// 文本中最后一个结句标点的字节下标与字节长度。
///
/// `foo.rs` 这类路径 / 文件名 / 版本号里的 `.` 紧跟 ASCII 字母数字，是「词内点」
/// 而非结句点；若把它当结句点，`…/session_digest.rs` 会被截成 `…/session_digest.`。
fn last_sentence_end(text: &str) -> Option<(usize, usize)> {
    let mut found = None;
    let mut chars = text.char_indices().peekable();
    while let Some((idx, c)) = chars.next() {
        if !SENTENCE_END.contains(&c) {
            continue;
        }
        if c == '.' && chars.peek().is_some_and(|(_, n)| n.is_ascii_alphanumeric()) {
            continue;
        }
        found = Some((idx, c.len_utf8()));
    }
    found
}

fn normalize_ws(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn session_title(prompt: &str) -> String {
    truncate_chars(prompt.replace('\n', " ").trim(), TITLE_CHARS)
}

fn truncate_chars(s: &str, max: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= max {
        return s.to_string();
    }
    format!("{}…", chars.into_iter().take(max).collect::<String>())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::message::ChatMessage;

    #[test]
    fn truncates_title_and_excerpt() {
        assert_eq!(session_title("hello"), "hello");
        assert!(session_title(&"x".repeat(100)).ends_with('…'));
        assert!(truncate_chars("abc", 10).len() <= 10);
    }

    #[test]
    fn excerpt_picks_last_assistant() {
        let msgs = vec![
            ChatMessage::user("fix bug"),
            ChatMessage::assistant("done fixing"),
        ];
        assert_eq!(excerpt_from_messages(&msgs).unwrap(), "done fixing");
    }

    #[test]
    fn excerpt_skips_runtime_noise_stubs() {
        // 回归：预算/故障收尾的桩文本不是「结论」，不能成为会话摘要的 outcome。
        let msgs = vec![
            ChatMessage::user("看一下这个 bug"),
            ChatMessage::assistant("根因是读闸熔断，已修在 lock.rs"),
            ChatMessage::assistant("(stopped: wall clock budget of 1000s reached)"),
        ];
        assert_eq!(
            excerpt_from_messages(&msgs).unwrap(),
            "根因是读闸熔断，已修在 lock.rs"
        );
    }

    #[test]
    fn excerpt_is_empty_when_only_noise() {
        let msgs = vec![ChatMessage::assistant(
            "(stopped: model returned an empty response 3 times)",
        )];
        assert!(excerpt_from_messages(&msgs).unwrap().is_empty());
    }

    #[test]
    fn discriminator_separates_sessions_with_same_title() {
        // 两个会话标题相同，但轮次/改动文件不同：判别串必须不同。
        let title_a = session_title("fix the flaky test");
        let title_b = session_title("fix the flaky test");
        assert_eq!(title_a, title_b);

        let files_a = vec!["src/alpha.rs".to_string()];
        let files_b = vec!["src/beta.rs".to_string()];
        let disc_a = title_discriminator(3, &files_a);
        let disc_b = title_discriminator(5, &files_b);
        assert_ne!(disc_a, disc_b);
        assert_eq!(disc_a, "· #3 alpha.rs");
        assert_eq!(disc_b, "· #5 beta.rs");
        assert_eq!(title_discriminator(3, &[]), "· #3");
    }

    #[test]
    fn empty_file_changes_mark_coverage() {
        let files: Vec<String> = vec![];
        let json = coverage_json(&files);
        assert_eq!(json, "[]");
        assert!(coverage_note(&json).is_some());

        let files = vec!["src/a.rs".to_string()];
        let json = coverage_json(&files);
        assert_ne!(json, "[]");
        assert!(coverage_note(&json).is_none());
    }

    #[test]
    fn rejects_oversized_single_line_conclusion() {
        let long = "x".repeat(CONCLUSION_MAX_CHARS + 1);
        assert_eq!(admit_conclusion(Some(long)), None);
        assert_eq!(admit_conclusion(Some("a\nb".to_string())), None);
        assert_eq!(admit_conclusion(None), None);
        assert_eq!(
            admit_conclusion(Some("ok".to_string())),
            Some("ok".to_string())
        );
    }

    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::Mutex;

    use crate::domain::run::{RunBudget, RunRecord, StoredRunEvent, TodoItem};
    use crate::domain::session_memory::WorkspaceSessionSummary;
    use crate::error::AgentError;
    use crate::ports::model::ModelConfig;
    use crate::ports::policy::ApprovalMode;
    use crate::ports::store::{CompactionArchiveRecord, UsageQuery, UsageRecord, UsageRow};

    fn root_run(run_id: &str, parent: Option<&str>, created_at_ms: i64) -> RunRecord {
        RunRecord {
            run_id: run_id.into(),
            workspace_root: PathBuf::from("/w"),
            user_prompt: format!("prompt {run_id}"),
            mode: 1,
            status: RunStatus::Completed,
            created_at_ms,
            updated_at_ms: created_at_ms,
            budget: RunBudget::default(),
            model: ModelConfig::direct("openai_compatible", "test", ""),
            parent_run_id: parent.map(str::to_string),
            fork_from_run_id: None,
            approval_mode: ApprovalMode::Auto,
            sandbox_policy: crate::SandboxPolicy::Unspecified,
            kind: RunKind::Root,
            todos: vec![],
            preset: None,
            tool_surface: crate::ToolSurface::Code,
            expert: String::new(),
            schedule_job_id: None,
        }
    }

    #[derive(Default)]
    struct FakeStore {
        runs: HashMap<String, RunRecord>,
        messages: HashMap<String, Vec<ChatMessage>>,
        summaries: Mutex<Vec<WorkspaceSessionSummary>>,
    }

    impl FakeStore {
        fn with(runs: Vec<RunRecord>, messages: &[(&str, Vec<ChatMessage>)]) -> Self {
            let mut store = Self::default();
            for run in runs {
                store.runs.insert(run.run_id.clone(), run);
            }
            for (run_id, msgs) in messages {
                store.messages.insert((*run_id).to_string(), msgs.clone());
            }
            store
        }

        fn written_summary(&self) -> Option<WorkspaceSessionSummary> {
            self.summaries.lock().unwrap().last().cloned()
        }
    }

    impl SessionStore for FakeStore {
        fn migrate(&self) -> AgentResult<()> {
            Ok(())
        }
        fn create_run(&self, _run: &RunRecord) -> AgentResult<()> {
            unimplemented!("session_digest tests never create runs")
        }
        fn update_run_status(&self, _run_id: &str, _status: RunStatus) -> AgentResult<()> {
            unimplemented!()
        }
        fn commit_interrupted_run(
            &self,
            _run_id: &str,
            _messages: Option<&[ChatMessage]>,
            _events: &[StoredRunEvent],
        ) -> AgentResult<bool> {
            unimplemented!()
        }
        fn update_run_todos(&self, _run_id: &str, _todos: &[TodoItem]) -> AgentResult<()> {
            unimplemented!()
        }
        fn update_run_model(&self, _run_id: &str, _model: &ModelConfig) -> AgentResult<()> {
            unimplemented!()
        }
        fn update_run_approval_mode(&self, _run_id: &str, _mode: ApprovalMode) -> AgentResult<()> {
            unimplemented!()
        }
        fn update_run_prompt(&self, _run_id: &str, _prompt: &str) -> AgentResult<()> {
            unimplemented!()
        }
        fn get_run(&self, run_id: &str) -> AgentResult<RunRecord> {
            self.runs
                .get(run_id)
                .cloned()
                .ok_or_else(|| AgentError::Other(format!("run {run_id} not found")))
        }
        fn list_runs(&self, limit: u32, include_subagents: bool) -> AgentResult<Vec<RunRecord>> {
            let mut runs: Vec<RunRecord> = self
                .runs
                .values()
                .filter(|r| include_subagents || r.kind == RunKind::Root)
                .cloned()
                .collect();
            runs.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms));
            runs.truncate(limit as usize);
            Ok(runs)
        }
        fn list_runs_by_session(
            &self,
            session_limit: u32,
            include_subagents: bool,
        ) -> AgentResult<Vec<RunRecord>> {
            self.list_runs(session_limit, include_subagents)
        }
        fn list_unfinished_runs(&self) -> AgentResult<Vec<RunRecord>> {
            unimplemented!()
        }
        fn append_event(&self, _event: &StoredRunEvent) -> AgentResult<()> {
            unimplemented!()
        }
        fn list_events(&self, _run_id: &str, _after_seq: u64) -> AgentResult<Vec<StoredRunEvent>> {
            unimplemented!()
        }
        fn last_event_seq(&self, _run_id: &str) -> AgentResult<u64> {
            unimplemented!()
        }
        fn last_event_at_ms(&self, _run_id: &str) -> AgentResult<i64> {
            unimplemented!()
        }
        fn replace_messages(&self, _run_id: &str, _messages: &[ChatMessage]) -> AgentResult<()> {
            unimplemented!()
        }
        fn load_messages(&self, run_id: &str) -> AgentResult<Vec<ChatMessage>> {
            Ok(self.messages.get(run_id).cloned().unwrap_or_default())
        }
        fn record_usage(&self, _usage: &UsageRecord) -> AgentResult<()> {
            unimplemented!()
        }
        fn query_usage(&self, _query: &UsageQuery) -> AgentResult<(Vec<UsageRow>, UsageRow)> {
            unimplemented!()
        }
        fn model_cache_get(&self, _cache_key: &str, _now_ms: i64) -> AgentResult<Option<String>> {
            unimplemented!()
        }
        fn model_cache_put(
            &self,
            _cache_key: &str,
            _profile: &str,
            _response_text: &str,
            _now_ms: i64,
            _expires_at_ms: i64,
        ) -> AgentResult<()> {
            unimplemented!()
        }
        fn put_compaction_archive(&self, _archive: &CompactionArchiveRecord) -> AgentResult<()> {
            unimplemented!()
        }
        fn get_compaction_archive(
            &self,
            _compaction_id: &str,
        ) -> AgentResult<Option<CompactionArchiveRecord>> {
            unimplemented!()
        }
        fn list_compaction_archives(
            &self,
            _run_id: &str,
        ) -> AgentResult<Vec<CompactionArchiveRecord>> {
            unimplemented!()
        }
        fn put_pruned_tool_blob(
            &self,
            _run_id: &str,
            _call_id: &str,
            _original_hash: &str,
            _content: &str,
        ) -> AgentResult<()> {
            unimplemented!()
        }
        fn get_pruned_tool_blob(
            &self,
            _run_id: &str,
            _call_id: &str,
            _original_hash: &str,
        ) -> AgentResult<Option<String>> {
            unimplemented!()
        }
        fn upsert_workspace_session_summary(
            &self,
            summary: &WorkspaceSessionSummary,
        ) -> AgentResult<()> {
            self.summaries.lock().unwrap().push(summary.clone());
            Ok(())
        }
        fn list_workspace_session_summaries(
            &self,
            _workspace_root: &str,
            _limit: u32,
            _exclude_session_root: Option<&str>,
        ) -> AgentResult<Vec<WorkspaceSessionSummary>> {
            unimplemented!()
        }
        fn list_session_run_ids(
            &self,
            _workspace_root: &str,
            _session_root_run_id: &str,
        ) -> AgentResult<Vec<String>> {
            unimplemented!()
        }
        fn delete_session(
            &self,
            _workspace_root: &str,
            _session_root_run_id: &str,
        ) -> AgentResult<Vec<String>> {
            unimplemented!()
        }
    }

    /// (a)(b)：三个 Root Run 的结论必须同时保留；命运行噪声的轮次整轮不进结果。
    #[test]
    fn session_conclusion_accumulates_root_turns() {
        let store = FakeStore::with(
            vec![
                root_run("r1", None, 10),
                root_run("r2", Some("r1"), 20),
                root_run("r3", Some("r2"), 30),
            ],
            &[
                (
                    "r1",
                    vec![ChatMessage::assistant(
                        "先读了一遍写入路径。\n\n**结论** 第一轮把摘要正文改为累计结论。",
                    )],
                ),
                (
                    "r2",
                    vec![ChatMessage::assistant(
                        "(stopped: wall clock budget of 1000s reached)",
                    )],
                ),
                (
                    "r3",
                    vec![ChatMessage::assistant(
                        "补了一圈边界。\n\n## 结论\n第三轮补上了去重与长度上限。",
                    )],
                ),
            ],
        );
        let out = session_conclusion(&store, "r1", "r3").unwrap();
        assert!(out.contains("第一轮把摘要正文改为累计结论。"), "{out}");
        assert!(out.contains("第三轮补上了去重与长度上限。"), "{out}");
        assert!(!out.contains("wall clock budget"), "{out}");
    }

    /// (d)：没有任何可用结论 → 空串（调用方据此不写 note）。
    #[test]
    fn session_conclusion_is_empty_without_conclusions() {
        let store = FakeStore::with(
            vec![root_run("r1", None, 10)],
            &[(
                "r1",
                vec![ChatMessage::assistant(
                    "(stopped: model returned an empty response 3 times)",
                )],
            )],
        );
        assert_eq!(session_conclusion(&store, "r1", "r1").unwrap(), "");
    }

    /// (c)：没有结论标记、正文是表格长文时，结果不得以表格行 / 半句结尾。
    #[test]
    fn session_conclusion_never_ends_mid_table_or_half_sentence() {
        let table_doc = "先看了一遍改动面。\n\n| 文件 | 改动 |\n| --- | --- |\n\
| crates/laji-core/src/session_digest.rs | 摘要正文改为累计结论 |\n\
| crates/laji-runtime/src/loop/engine.rs | 未改 |\n";
        let store = FakeStore::with(
            vec![root_run("r1", None, 10)],
            &[("r1", vec![ChatMessage::assistant(table_doc)])],
        );
        let out = session_conclusion(&store, "r1", "r1").unwrap();
        assert!(out.starts_with("先看了一遍改动面。"), "{out}");
        assert_eq!(out.matches('|').count(), 0, "{out}");
        let last = out.chars().last().expect("结果不得为空");
        assert!(!"|、：…".contains(last), "尾巴悬空: {out}");
    }

    /// 回退路径：预算内没有整句就不取（宁可少取，不可截半句）。
    #[test]
    fn sentence_prefix_drops_unterminated_long_text() {
        let long = "甲".repeat(TURN_CONCLUSION_MAX_CHARS + 50);
        assert_eq!(sentence_prefix(&long), None);
        assert_eq!(
            sentence_prefix("这一轮没有结句标点但长度够").as_deref(),
            Some("这一轮没有结句标点但长度够")
        );
    }

    /// `persist_session_summary` 把 `outcome_excerpt` 写成累计结论。
    #[test]
    fn persist_session_summary_writes_cumulative_conclusion() {
        let store = FakeStore::with(
            vec![root_run("r1", None, 10), root_run("r2", Some("r1"), 20)],
            &[
                (
                    "r1",
                    vec![ChatMessage::assistant("**结论** 第一轮定位了截断问题。")],
                ),
                (
                    "r2",
                    vec![ChatMessage::assistant("**结论** 第二轮改成累计结论。")],
                ),
            ],
        );
        persist_session_summary(
            &store,
            None,
            Path::new("/w"),
            "r2",
            RunStatus::Completed,
            &[],
            20,
            true,
            None,
        )
        .unwrap();
        let summary = store.written_summary().expect("必须 upsert 摘要");
        assert_eq!(
            summary.outcome_excerpt,
            "第一轮定位了截断问题。\n第二轮改成累计结论。"
        );
    }

    /// 情景层：调用方没给 `conclusion` 时用 `outcome_excerpt` 兜底，
    /// episode 正文因此带上一句「上次聊到哪」（否则情景记忆只剩 status/turns/files 空壳）。
    #[test]
    fn episode_narrative_carries_conclusion_when_caller_gives_none() {
        let store = FakeStore::with(
            vec![root_run("r1", None, 10)],
            &[(
                "r1",
                vec![ChatMessage::assistant("**结论** 换掉了主键重复的实现。")],
            )],
        );
        persist_session_summary(
            &store,
            None,
            Path::new("/w"),
            "r1",
            RunStatus::Completed,
            &[],
            10,
            true,
            None,
        )
        .unwrap();
        let summary = store.written_summary().expect("必须 upsert 摘要");
        assert_eq!(
            summary.conclusion.as_deref(),
            Some("换掉了主键重复的实现。")
        );
        let narrative = session_narrative(&summary);
        assert!(narrative.starts_with("status=Completed"), "{narrative}");
        assert!(
            narrative.contains("换掉了主键重复的实现。"),
            "episode 正文没带结论: {narrative}"
        );
    }

    // ==== 独立回归：QA 新增的对抗性用例（只加测试，不改源码逻辑）====

    /// 对抗 1：`**结论**` 段后面紧跟 markdown 表格，且表格单元格里含句号。
    /// 期望：结论段本身被取到，且结果中不得出现任何 `|`（表格残片）。
    #[test]
    fn qa_conclusion_followed_by_table_must_not_leak_table_fragments() {
        let body = "先读了一遍写入路径。\n\n\
**结论** 本轮把摘要正文改为累计结论。\n\
| 文件 | 改动 |\n\
| --- | --- |\n\
| crates/laji-core/src/session_digest.rs | 已修复截断。 |\n\
| crates/laji-runtime/src/loop/engine.rs | 未改 |\n";
        let store = FakeStore::with(
            vec![root_run("r1", None, 10)],
            &[("r1", vec![ChatMessage::assistant(body)])],
        );
        let out = session_conclusion(&store, "r1", "r1").unwrap();
        assert!(
            out.contains("本轮把摘要正文改为累计结论。"),
            "结论段应被取到: {out:?}"
        );
        assert!(
            !out.contains('|'),
            "结论里不得出现 markdown 表格残片: {out:?}"
        );
    }

    /// 对抗 2：多轮里 `(stopped: …)` 噪声与 `**结论**` 混杂，噪声整轮跳过。
    #[test]
    fn qa_noise_and_conclusion_mixed_turns_noise_must_not_survive() {
        let store = FakeStore::with(
            vec![
                root_run("r1", None, 10),
                root_run("r2", Some("r1"), 20),
                root_run("r3", Some("r2"), 30),
            ],
            &[
                (
                    "r1",
                    vec![ChatMessage::assistant(
                        "(stopped: wall clock budget of 900s reached)",
                    )],
                ),
                (
                    "r2",
                    vec![ChatMessage::assistant(
                        "**结论** 第二轮把标题判别串补上了。",
                    )],
                ),
                (
                    "r3",
                    vec![ChatMessage::assistant(
                        "(stopped: model returned an empty response 3 times)",
                    )],
                ),
            ],
        );
        let out = session_conclusion(&store, "r1", "r3").unwrap();
        assert_eq!(out, "第二轮把标题判别串补上了。");
        assert!(!out.to_ascii_lowercase().contains("stopped"), "{out}");
        assert!(!out.contains("wall clock"), "{out}");
        assert!(
            !out.to_ascii_lowercase().contains("empty response"),
            "{out}"
        );
    }

    /// 对抗 3：4 轮，第 1 与第 4 轮结论相同、第 2/3 轮不同。
    /// 期望：相同结论去重；未超上限时全部不同结论保留且按时间升序。
    #[test]
    fn qa_dedups_repeated_conclusion_and_keeps_chronological_order() {
        let store = FakeStore::with(
            vec![
                root_run("r1", None, 10),
                root_run("r2", Some("r1"), 20),
                root_run("r3", Some("r2"), 30),
                root_run("r4", Some("r3"), 40),
            ],
            &[
                (
                    "r1",
                    vec![ChatMessage::assistant("**结论** 第一轮定位了硬截断问题。")],
                ),
                (
                    "r2",
                    vec![ChatMessage::assistant("**结论** 第二轮改成累计结论。")],
                ),
                (
                    "r3",
                    vec![ChatMessage::assistant("**结论** 第三轮补上去重。")],
                ),
                (
                    "r4",
                    vec![ChatMessage::assistant("**结论** 第一轮定位了硬截断问题。")],
                ),
            ],
        );
        let out = session_conclusion(&store, "r1", "r4").unwrap();
        assert_eq!(out.matches("第一轮定位了硬截断问题。").count(), 1, "{out}");
        assert_eq!(out.matches("第二轮改成累计结论。").count(), 1, "{out}");
        assert_eq!(out.matches("第三轮补上去重。").count(), 1, "{out}");
        assert_eq!(
            out,
            "第一轮定位了硬截断问题。\n第二轮改成累计结论。\n第三轮补上去重。"
        );
    }

    /// 对抗 4：无结论标记、正文末尾是 markdown 表格行（以 `|` 结尾）。
    /// 期望：回退路径整句收尾，不得以 `|` 结尾，也不含表格残片。
    #[test]
    fn qa_fallback_body_ending_in_table_row_still_sentence_ends() {
        let body = "先把边界改了一圈。\n\n\
| 模块 | 状态 |\n\
| --- | --- |\n\
| session_digest | 完成 |\n\
| engine | 未改 |\n";
        let store = FakeStore::with(
            vec![root_run("r1", None, 10)],
            &[("r1", vec![ChatMessage::assistant(body)])],
        );
        let out = session_conclusion(&store, "r1", "r1").unwrap();
        assert_eq!(out, "先把边界改了一圈。");
        let last = out.chars().last().unwrap();
        assert!(!['|', '、', '：', '…'].contains(&last), "尾巴悬空: {out:?}");
    }

    /// 对抗 5：纯数字 / 空白 / 只有 `…` 的助手正文不得进入结论。
    #[test]
    fn qa_numeric_blank_and_ellipsis_bodies_are_rejected() {
        let store = FakeStore::with(
            vec![
                root_run("r1", None, 10),
                root_run("r2", Some("r1"), 20),
                root_run("r3", Some("r2"), 30),
            ],
            &[
                ("r1", vec![ChatMessage::assistant("2")]),
                ("r2", vec![ChatMessage::assistant("   \n  ")]),
                ("r3", vec![ChatMessage::assistant("…")]),
            ],
        );
        assert_eq!(session_conclusion(&store, "r1", "r3").unwrap(), "");
    }

    /// 对抗 6：累计结论超总长上限时，丢最旧的整条、不截断最新，且保留的都是完整段。
    #[test]
    fn qa_over_budget_drops_oldest_whole_segments_keeps_newest() {
        let body = |n: usize| {
            ChatMessage::assistant(format!(
                "**结论** 第{n}轮完成，{}。",
                "补边界与回归".repeat(60)
            ))
        };
        let runs: Vec<RunRecord> = (1..=8)
            .map(|n| {
                let parent = (n > 1).then(|| format!("r{}", n - 1));
                root_run(&format!("r{n}"), parent.as_deref(), n as i64 * 10)
            })
            .collect();
        let messages: Vec<(String, Vec<ChatMessage>)> =
            (1..=8).map(|n| (format!("r{n}"), vec![body(n)])).collect();
        let msg_refs: Vec<(&str, Vec<ChatMessage>)> = messages
            .iter()
            .map(|(id, m)| (id.as_str(), m.clone()))
            .collect();
        let store = FakeStore::with(runs, &msg_refs);
        let out = session_conclusion(&store, "r1", "r8").unwrap();
        assert!(out.contains("第8轮"), "最新一条必须保留: {out:?}");
        assert!(!out.contains("第1轮"), "最旧的整条必须被丢: {out:?}");
        for line in out.lines() {
            assert!(line.ends_with('。'), "保留的必须是完整段而非截断: {line:?}");
        }
    }

    /// 对抗 7（需求 6）：Subagent Run 不得写入会话摘要。
    #[test]
    fn qa_subagent_run_is_never_written() {
        let mut sub = root_run("s1", Some("r1"), 10);
        sub.kind = RunKind::Subagent;
        let store = FakeStore::with(
            vec![root_run("r1", None, 5), sub],
            &[(
                "s1",
                vec![ChatMessage::assistant("**结论** 子 agent 的结论。")],
            )],
        );
        let built = build_session_summary(&store, "s1", RunStatus::Completed, &[], 10).unwrap();
        assert!(built.is_none(), "Subagent 不应产出会话摘要: {built:?}");
    }

    // ==== 第二轮 QA 对抗：行内 `|`、词内点、省略号收尾、表格前后双结论 ====

    /// 对抗 8：正文里 `` `a | b` `` 这种行内代码含 `|`，不得被当成表格行整段剔除。
    #[test]
    fn qa_inline_code_pipe_is_not_mistaken_for_a_table_row() {
        let body = "先扫了一遍用例面。\n\n\
**结论** 命中条件写成 `a | b` 才算数，别整段吞掉。\n";
        let store = FakeStore::with(
            vec![root_run("r1", None, 10)],
            &[("r1", vec![ChatMessage::assistant(body)])],
        );
        let out = session_conclusion(&store, "r1", "r1").unwrap();
        assert_eq!(out, "命中条件写成 `a | b` 才算数，别整段吞掉。");
    }

    /// 对抗 9：词内点（文件名 `session_digest.rs`）不得被当成结句点，正文不得被截在 `.rs` 前。
    #[test]
    fn qa_word_internal_dot_does_not_cut_a_file_path() {
        let body = "**结论** 本轮只改了 crates/laji-core/src/session_digest.rs 这一个文件";
        let store = FakeStore::with(
            vec![root_run("r1", None, 10)],
            &[("r1", vec![ChatMessage::assistant(body)])],
        );
        let out = session_conclusion(&store, "r1", "r1").unwrap();
        assert_eq!(
            out,
            "本轮只改了 crates/laji-core/src/session_digest.rs 这一个文件"
        );
        assert!(!out.ends_with("session_digest."), "路径被点号截断: {out:?}");
    }

    /// 对抗 10：小数 / 章节号里的点不结句，但整句收尾仍要成立且不以 `…` 结尾。
    #[test]
    fn qa_decimal_and_section_number_do_not_break_sentence_ending() {
        let body = "**结论** 覆盖率从 0.24 抬到 0.35，细节见 §4.2。\n";
        let store = FakeStore::with(
            vec![root_run("r1", None, 10)],
            &[("r1", vec![ChatMessage::assistant(body)])],
        );
        let out = session_conclusion(&store, "r1", "r1").unwrap();
        assert_eq!(out, "覆盖率从 0.24 抬到 0.35，细节见 §4.2。");
        assert!(!out.ends_with('…'), "不得以省略号收尾: {out:?}");
    }

    /// 对抗 11：正文以 `…` 收尾时，回退到上一个完整句，且结果不以 `…` 结尾。
    #[test]
    fn qa_ellipsis_tail_falls_back_to_last_full_sentence() {
        let body = "**结论** 第一段已经改完并跑通了回归。第二段还没写完…\n";
        let store = FakeStore::with(
            vec![root_run("r1", None, 10)],
            &[("r1", vec![ChatMessage::assistant(body)])],
        );
        let out = session_conclusion(&store, "r1", "r1").unwrap();
        assert_eq!(out, "第一段已经改完并跑通了回归。");
        assert!(!out.ends_with('…'), "不得以省略号收尾: {out:?}");
    }

    /// 对抗 12：表格夹在两个结论句中间时，必须给出一句完整结论而不是空串/半句。
    #[test]
    fn qa_table_between_two_conclusion_sentences_keeps_a_whole_sentence() {
        let body = "**结论** 表格之前的结论句已经完成。\n\
| 文件 | 改动 |\n\
| --- | --- |\n\
**结论** 表格之后的结论句也已完成。\n";
        let store = FakeStore::with(
            vec![root_run("r1", None, 10)],
            &[("r1", vec![ChatMessage::assistant(body)])],
        );
        let out = session_conclusion(&store, "r1", "r1").unwrap();
        assert_eq!(out, "表格之前的结论句已经完成。");
        assert!(!out.contains('|'), "结论里不得出现表格残片: {out:?}");
    }

    /// 对抗 13：引用块里的 markdown 表格（`> | 文件 | 改动 |`）不得混进结论正文。
    ///
    /// 已证实失败：`prose_lines` 仅按行首字符剔表格，`>` 前缀绕过了 `is_prose_line`。
    /// 保留复现，待源码修复后去掉 `#[ignore]`。
    #[test]
    #[ignore = "已知源码 Bug：引用块表格行泄漏进结论正文（见同名报告）"]
    fn qa_blockquoted_table_row_must_not_leak_into_conclusion() {
        let body = "**结论** 第一句已经完成。\n\
> | 文件 | 改动 |\n\
> | --- | --- |\n\
最后补充一句。\n";
        let store = FakeStore::with(
            vec![root_run("r1", None, 10)],
            &[("r1", vec![ChatMessage::assistant(body)])],
        );
        let out = session_conclusion(&store, "r1", "r1").unwrap();
        assert!(!out.contains('|'), "表格行不得混进结论: {out:?}");
        assert!(!out.contains("---"), "表格分隔行不得混进结论: {out:?}");
    }

    /// 对抗 14：直接钉住「词内点不是结句点」启发式本身（这才是上一轮第二个缺陷的真正守卫）。
    #[test]
    fn qa_last_sentence_end_ignores_intra_word_dots() {
        assert_eq!(last_sentence_end("看 crates/a.rs"), None);
        assert_eq!(last_sentence_end("0.35"), None);
        assert_eq!(last_sentence_end("§4.2"), None);
        assert!(last_sentence_end("看 crates/a.rs 了。").is_some());
        assert!(last_sentence_end("完成了.").is_some());
    }

    /// 设计缺口（仅为存档现状，不代表期望行为）：标记段短于 MIN_CONCLUSION_BODY_CHARS 时，
    /// `extract_conclusion` 丢弃标记段并回退到**整段正文**，于是标记原文 `**结论**` 与后续过程
    /// 文字一起被写进情景记忆正文。预期正文里不应再出现标记。
    #[test]
    fn qa_gap_short_marked_sentence_reintroduces_marker_and_process_text() {
        let body = "**结论** 好了。\n\n先读了代码，又跑了回归。\n";
        let store = FakeStore::with(
            vec![root_run("r1", None, 10)],
            &[("r1", vec![ChatMessage::assistant(body)])],
        );
        let out = session_conclusion(&store, "r1", "r1").unwrap();
        assert_eq!(out, "**结论** 好了。 先读了代码，又跑了回归。");
    }

    /// 对抗 16：普通散文行以「结论性…」开头（「结论」后无分隔符）不得被当成结论标记。
    ///
    /// 已证实失败：`strip_conclusion_marker` 只 `strip_prefix("结论")`，不要求后面紧跟分隔符，
    /// 「结论性判断」被当成标记，输出变成「性判断还需要更多证据。」。保留复现，待源码修复。
    #[test]
    #[ignore = "已知源码 Bug：行首「结论」二字前缀碰撞，普通词被当成结论标记"]
    fn qa_word_starting_with_conclusion_prefix_must_not_be_read_as_marker() {
        let body = "先看了一遍上下文。\n\n结论性判断还需要更多证据。\n";
        let store = FakeStore::with(
            vec![root_run("r1", None, 10)],
            &[("r1", vec![ChatMessage::assistant(body)])],
        );
        let out = session_conclusion(&store, "r1", "r1").unwrap();
        assert_eq!(out, "先看了一遍上下文。 结论性判断还需要更多证据。");
    }
}
