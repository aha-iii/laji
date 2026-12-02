//! Plan 归档：把计划落成工作区内真实的 `.laji/plans/<日期>-<slug>.plan.md`。
//!
//! 对齐 Cursor 的 plan 语义：计划不是聊天里的一段文本，而是一个可编辑、可留档的文件，
//! 前端计划页签打开的就是这条路径。文件名带日期前缀 —— 跨天留档；同一串计划 Run 里已经
//! 归档过的计划**就地改同一个文件**（[`archive_into`] 的 `reuse`），不堆一堆版本，也不因为
//! 标题变了就另开一份。front matter 里的 `todos:` 是结构化待办（id / content / status），
//! 让「改计划」能只改那几行，而不是整篇重写。

use std::fs;
use std::path::Path;

use chrono::{DateTime, Local};
use laji_core::{AgentError, AgentResult};

/// 工作区内的计划目录（相对 workspace root，事件里用正斜杠）。
pub const PLANS_DIR: &str = ".laji/plans";

/// slug 的最大字符数（中文按字符计，避免超长文件名）。
const MAX_SLUG_CHARS: usize = 60;

/// 标题的最大字符数。
const MAX_TITLE_CHARS: usize = 120;

/// slug 规则与前端 `planVirtualPath`（`apps/laji-agent/src/renderer/state/desktop.ts`）保持同构：
/// 字母数字保留（含中文）、小写化，其余字符折叠成单个 `-`，两端去 `-`，空则退回 `plan`。
pub fn slug(title: &str) -> String {
    let mut out = String::new();
    let mut pending_dash = false;
    for ch in title.trim().chars() {
        if ch.is_alphanumeric() {
            if pending_dash && !out.is_empty() {
                out.push('-');
            }
            pending_dash = false;
            for lower in ch.to_lowercase() {
                out.push(lower);
            }
        } else {
            pending_dash = true;
        }
        if out.chars().count() >= MAX_SLUG_CHARS {
            break;
        }
    }
    if out.is_empty() {
        "plan".to_string()
    } else {
        out
    }
}

/// 计划标题：优先取一级标题 `# title`，否则第一个非空行（去掉前导 `#`），再否则 `plan`。
///
/// `## Plan` 是计划段的包装标题，不是计划自己的名字，所以跳过二级及以下。
pub fn derive_title(plan_markdown: &str) -> String {
    let mut body_line: Option<String> = None;
    let mut heading_line: Option<String> = None;
    for line in plan_markdown.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with("```") {
            continue;
        }
        if let Some(rest) = t.strip_prefix("# ") {
            let title = truncate_title(rest);
            if !title.is_empty() {
                return title;
            }
            continue;
        }
        if t.starts_with('#') {
            // 包装标题（`## Plan`）：只有在没有正文行时才拿来当名字。
            if heading_line.is_none() {
                let title = truncate_title(t.trim_start_matches('#').trim());
                if !title.is_empty() {
                    heading_line = Some(title);
                }
            }
            continue;
        }
        if body_line.is_none() {
            body_line = Some(truncate_title(t));
        }
    }
    body_line
        .or(heading_line)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "plan".to_string())
}

fn truncate_title(s: &str) -> String {
    let s = s.trim().trim_end_matches('#').trim();
    s.chars().take(MAX_TITLE_CHARS).collect()
}

/// 计划文件名（不含目录）：`<yyyyMMdd>-<slug>.plan.md`。
pub fn plan_file_name(date_stamp: &str, title: &str) -> String {
    format!("{date_stamp}-{}.plan.md", slug(title))
}

/// front matter 里的结构化待办。
///
/// 正文的 `- [ ]` / `- [x]` 清单行是唯一真相源，这里只是它落成数据的形态：让前端与后续改稿
/// 都能读「第几条、做什么、做没做」，而不是回头猜正文里哪几行算步骤。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Todo {
    pub id: String,
    pub content: String,
    /// `pending` / `done`。
    pub status: &'static str,
}

/// 从计划正文抽出待办。
///
/// 步骤口径直接复用 Build 播种的 `extract_plan_step_contents`（checkbox → 编号 → 中文分节），
/// 所以模型写成裸要点也能落出 todos；`done` 只认 `- [x]` / `- [X]`。
pub fn parse_todos(plan_markdown: &str) -> Vec<Todo> {
    let done: Vec<String> = plan_markdown
        .lines()
        .filter_map(|line| {
            let t = line.trim();
            t.strip_prefix("- [x]")
                .or_else(|| t.strip_prefix("- [X]"))
                .map(|body| body.trim().to_string())
                .filter(|body| !body.is_empty())
        })
        .collect();
    let mut out: Vec<Todo> = Vec::new();
    for content in crate::plan::extract_plan_step_contents(plan_markdown) {
        let status = if done.iter().any(|d| d == &content) {
            "done"
        } else {
            "pending"
        };
        let id = unique_todo_id(&slug(&content), &out);
        out.push(Todo {
            id,
            content,
            status,
        });
    }
    out
}

fn unique_todo_id(base: &str, taken: &[Todo]) -> String {
    if !taken.iter().any(|t| t.id == base) {
        return base.to_string();
    }
    let mut n = 2;
    loop {
        let candidate = format!("{base}-{n}");
        if !taken.iter().any(|t| t.id == candidate) {
            return candidate;
        }
        n += 1;
    }
}

/// 归档正文：YAML front matter + 计划 markdown 原文。
pub fn render(
    plan_markdown: &str,
    run_id: &str,
    title: &str,
    status: &str,
    created_at: &str,
    updated_at: &str,
) -> String {
    let mut front = format!(
        "---\nrun_id: {run_id}\ntitle: {title:?}\nstatus: {status}\ncreated_at: {created_at}\nupdated_at: {updated_at}\n"
    );
    let todos = parse_todos(plan_markdown);
    if !todos.is_empty() {
        front.push_str("todos:\n");
        for todo in &todos {
            front.push_str(&format!(
                "  - id: {}\n    content: {:?}\n    status: {}\n",
                todo.id, todo.content, todo.status
            ));
        }
    }
    format!("{front}---\n\n{}\n", plan_markdown.trim_end())
}

/// 归档计划并返回工作区相对路径（正斜杠）。同日同名覆写。
pub fn archive(
    workspace: &Path,
    run_id: &str,
    plan_markdown: &str,
    status: &str,
) -> AgentResult<String> {
    archive_into(workspace, run_id, plan_markdown, status, None)
}

/// 归档 / 改稿：`reuse` 指向计划目录里的已有文件时**就地改那一份**，否则按日期 + 标题新开。
///
/// 「改稿」= 同一串计划 Run 里的下一轮交付。`created_at` 保留首次归档时间，`updated_at`
/// 每次改写都刷新，所以一份计划的修订史在文件里是可见的，而不是散在多个文件里。
pub fn archive_into(
    workspace: &Path,
    run_id: &str,
    plan_markdown: &str,
    status: &str,
    reuse: Option<&str>,
) -> AgentResult<String> {
    let now = Local::now();
    let rel = match reuse.map(|p| p.replace('\\', "/")) {
        Some(rel) if is_safe_rel_path(&rel) && rel.starts_with(&format!("{PLANS_DIR}/")) => rel,
        _ => format!(
            "{PLANS_DIR}/{}",
            plan_file_name(
                &now.format("%Y%m%d").to_string(),
                &derive_title(plan_markdown)
            )
        ),
    };
    write_at(workspace, &rel, run_id, plan_markdown, status, &now)?;
    Ok(rel)
}

/// 查这批 Run（由近到远）里谁已经归档过计划，返回那份文件的工作区相对路径。
///
/// 用来把「改稿」收敛到同一个文件：计划 Run 交付即结束，改稿发生在它的下游 Run 里，
/// 只能靠祖先链找回上一份计划。文件不存在、目录缺失或没有命中 → `None`（退化成新开一份）。
pub fn find_plan_for_runs(workspace: &Path, run_ids: &[String]) -> Option<String> {
    if run_ids.is_empty() {
        return None;
    }
    let mut archived: Vec<(String, String)> = Vec::new();
    for entry in fs::read_dir(workspace.join(PLANS_DIR)).ok()?.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.ends_with(".plan.md") {
            continue;
        }
        let Ok(text) = fs::read_to_string(entry.path()) else {
            continue;
        };
        let Some(owner) = text
            .lines()
            .find_map(|l| l.strip_prefix("run_id:").map(|v| v.trim().to_string()))
            .filter(|v| !v.is_empty())
        else {
            continue;
        };
        archived.push((owner, format!("{PLANS_DIR}/{name}")));
    }
    run_ids
        .iter()
        .find_map(|id| archived.iter().find(|(owner, _)| owner == id))
        .map(|(_, rel)| rel.clone())
}

/// 覆写已知路径的计划（approve / reject 后只改状态时用）。
///
/// 复用归档时算出的路径，避免批准跨过零点后又多出一个文件。
pub fn rewrite(
    workspace: &Path,
    rel_path: &str,
    run_id: &str,
    plan_markdown: &str,
    status: &str,
) -> AgentResult<()> {
    write_at(
        workspace,
        rel_path,
        run_id,
        plan_markdown,
        status,
        &Local::now(),
    )
}

/// 把已落盘计划的 front-matter `status:` 改成终态（`approved` / `rejected`）。
///
/// 计划 Run 在交付计划时就收尾，没有决议可等；终端客户端在 Build / 拒绝那一刻调用这里，
/// 让留档状态追上用户决定。文件不存在、路径越出工作区或已经是该状态 → `Ok(false)`。
pub fn set_status(workspace: &Path, rel_path: &str, status: &str) -> AgentResult<bool> {
    if !is_safe_rel_path(rel_path) {
        return Ok(false);
    }
    let abs = workspace.join(rel_path);
    let text = match fs::read_to_string(&abs) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => {
            return Err(AgentError::Other(format!(
                "plan archive: cannot read {}: {e}",
                abs.display()
            )))
        }
    };
    let mut out = String::with_capacity(text.len());
    let mut in_front = false;
    let mut closed = false;
    let mut changed = false;
    for (i, line) in text.split_inclusive('\n').enumerate() {
        let bare = line.trim_end_matches(['\n', '\r']);
        if i == 0 && bare.trim() == "---" {
            in_front = true;
            out.push_str(line);
            continue;
        }
        if in_front && !closed {
            if bare.trim() == "---" {
                closed = true;
                out.push_str(line);
                continue;
            }
            if !changed && bare.trim_start().starts_with("status:") {
                let existing = bare.trim_start().trim_start_matches("status:").trim();
                if existing == status {
                    return Ok(false);
                }
                let indent: String = bare.chars().take_while(|c| c.is_whitespace()).collect();
                let eol = &line[bare.len()..];
                out.push_str(&format!("{indent}status: {status}{eol}"));
                changed = true;
                continue;
            }
        }
        out.push_str(line);
    }
    if !changed {
        return Ok(false);
    }
    fs::write(&abs, out).map_err(|e| {
        AgentError::Other(format!("plan archive: cannot write {}: {e}", abs.display()))
    })?;
    Ok(true)
}

fn is_safe_rel_path(rel_path: &str) -> bool {
    if rel_path.trim().is_empty() {
        return false;
    }
    if rel_path.starts_with('/') || rel_path.starts_with('\\') || rel_path.contains(':') {
        return false;
    }
    !rel_path.split(['/', '\\']).any(|seg| seg == "..")
}

fn write_at(
    workspace: &Path,
    rel_path: &str,
    run_id: &str,
    plan_markdown: &str,
    status: &str,
    now: &DateTime<Local>,
) -> AgentResult<()> {
    let abs = workspace.join(rel_path);
    if let Some(dir) = abs.parent() {
        fs::create_dir_all(dir).map_err(|e| {
            AgentError::Other(format!(
                "plan archive: cannot create {}: {e}",
                dir.display()
            ))
        })?;
    }
    // 已归档过的文件保留首次创建时间：改写只更新正文、待办与状态。
    let created_at =
        existing_created_at(&abs).unwrap_or_else(|| now.format("%Y-%m-%dT%H:%M:%S").to_string());
    let updated_at = now.format("%Y-%m-%dT%H:%M:%S").to_string();
    let body = render(
        plan_markdown,
        run_id,
        &derive_title(plan_markdown),
        status,
        &created_at,
        &updated_at,
    );
    fs::write(&abs, body).map_err(|e| {
        AgentError::Other(format!("plan archive: cannot write {}: {e}", abs.display()))
    })
}

fn existing_created_at(path: &Path) -> Option<String> {
    let text = fs::read_to_string(path).ok()?;
    text.lines()
        .find_map(|l| l.strip_prefix("created_at:").map(|v| v.trim().to_string()))
        .filter(|v| !v.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn set_status_only_rewrites_the_front_matter_line() {
        let dir = tempfile::tempdir().unwrap();
        let rel = archive(dir.path(), "run-9", "## Plan\n\n- [ ] 落盘", "draft").unwrap();
        assert!(set_status(dir.path(), &rel, "approved").unwrap());
        let text = fs::read_to_string(dir.path().join(&rel)).unwrap();
        assert!(text.contains("status: approved"), "{text}");
        assert!(text.contains("- [ ] 落盘"), "正文不动: {text}");
        // 已是该状态 → 不算改写。
        assert!(!set_status(dir.path(), &rel, "approved").unwrap());
        assert!(set_status(dir.path(), &rel, "rejected").unwrap());
        let text = fs::read_to_string(dir.path().join(&rel)).unwrap();
        assert!(text.contains("status: rejected"), "{text}");
    }

    #[test]
    fn set_status_refuses_paths_outside_the_workspace() {
        let dir = tempfile::tempdir().unwrap();
        for bad in ["../escape.plan.md", "/abs.plan.md", "C:\\x.plan.md", "  "] {
            assert!(!set_status(dir.path(), bad, "approved").unwrap(), "{bad}");
        }
        assert!(!set_status(dir.path(), ".laji/plans/missing.plan.md", "approved").unwrap());
    }

    #[test]
    fn slug_mirrors_frontend_rules() {
        assert_eq!(slug("Plan Mode: Cursor Align!"), "plan-mode-cursor-align");
        assert_eq!(slug("计划模式：对齐 Cursor"), "计划模式-对齐-cursor");
        assert_eq!(slug("   "), "plan");
        assert_eq!(slug("a---b"), "a-b");
    }

    #[test]
    fn title_prefers_h1_over_wrapper_heading() {
        assert_eq!(
            derive_title("## Plan\n\n# 对齐 Cursor\n\n正文"),
            "对齐 Cursor"
        );
        assert_eq!(derive_title("## Plan\n\n纯文本计划"), "纯文本计划");
        assert_eq!(derive_title(""), "plan");
    }

    #[test]
    fn archive_writes_front_matter_and_keeps_created_at() {
        let dir = tempfile::tempdir().unwrap();
        let rel = archive(
            dir.path(),
            "run-1",
            "## Plan\n\n# 对齐 Cursor\n\n- [ ] 落盘",
            "draft",
        )
        .unwrap();
        assert!(rel.starts_with(".laji/plans/"));
        assert!(rel.ends_with("-对齐-cursor.plan.md"), "rel = {rel}");

        let first = fs::read_to_string(dir.path().join(&rel)).unwrap();
        assert!(first.contains("run_id: run-1"));
        assert!(first.contains("status: draft"));
        assert!(first.contains("- [ ] 落盘"));

        rewrite(
            dir.path(),
            &rel,
            "run-1",
            "## Plan\n\n# 对齐 Cursor\n\n- [x] 落盘",
            "approved",
        )
        .unwrap();
        let second = fs::read_to_string(dir.path().join(&rel)).unwrap();
        assert!(second.contains("status: approved"));
        assert!(second.contains("- [x] 落盘"));
        assert!(
            first.lines().any(|l| l.starts_with("created_at:"))
                && second
                    .lines()
                    .find(|l| l.starts_with("created_at:"))
                    .map(|l| l.to_string())
                    == first
                        .lines()
                        .find(|l| l.starts_with("created_at:"))
                        .map(|l| l.to_string())
        );
    }

    #[test]
    fn rewrite_after_midnight_reuses_archive_path() {
        let dir = tempfile::tempdir().unwrap();
        let rel = archive(dir.path(), "run-2", "# 计划\n\n- [ ] a", "draft").unwrap();
        rewrite(dir.path(), &rel, "run-2", "# 计划\n\n- [ ] a", "rejected").unwrap();
        let files: Vec<_> = fs::read_dir(dir.path().join(PLANS_DIR))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(files.len(), 1, "files = {files:?}");
    }

    #[test]
    fn front_matter_carries_structured_todos() {
        let dir = tempfile::tempdir().unwrap();
        let plan = "## Plan\n\n# 对齐 Cursor\n\n- [ ] 改 policy\n- [x] 落盘\n- [ ] 改 policy\n";
        let rel = archive(dir.path(), "run-3", plan, "draft").unwrap();
        let text = fs::read_to_string(dir.path().join(&rel)).unwrap();
        let todos = parse_todos(plan);
        assert_eq!(todos.len(), 3, "{todos:?}");
        assert_eq!(todos[0].status, "pending");
        assert_eq!(todos[1].status, "done");
        assert_eq!(todos[2].id, "改-policy-2", "重名待办要能区分: {todos:?}");
        assert!(text.contains("todos:\n  - id: 改-policy"), "{text}");
        assert!(text.contains("    status: done"), "{text}");
        assert!(text.contains("updated_at: "), "{text}");
    }

    #[test]
    fn no_todo_block_when_plan_has_no_checklist() {
        let dir = tempfile::tempdir().unwrap();
        let rel = archive(
            dir.path(),
            "run-4",
            "## Plan\n\n# 纯回答\n\n没有清单",
            "draft",
        )
        .unwrap();
        let text = fs::read_to_string(dir.path().join(&rel)).unwrap();
        assert!(!text.contains("todos:"), "{text}");
    }

    #[test]
    fn archive_into_reuses_the_ancestor_plan_file() {
        let dir = tempfile::tempdir().unwrap();
        let first = archive(dir.path(), "run-old", "# 泰山\n\n- [ ] 核价", "draft").unwrap();
        let found = find_plan_for_runs(dir.path(), &["run-other".into(), "run-old".into()]);
        assert_eq!(found.as_deref(), Some(first.as_str()));

        // 改稿：标题变了也落到同一份文件，created_at 不变、updated_at 与正文刷新。
        let reuse = archive_into(
            dir.path(),
            "run-new",
            "# 泰山两日\n\n- [x] 核价\n- [ ] 补岱庙",
            "draft",
            found.as_deref(),
        )
        .unwrap();
        assert_eq!(reuse, first, "改稿不能新开文件");
        let text = fs::read_to_string(dir.path().join(&reuse)).unwrap();
        assert!(text.contains("run_id: run-new"), "{text}");
        assert!(text.contains("title: \"泰山两日\""), "{text}");
        assert!(text.contains("- [x] 核价"), "{text}");
        let files: Vec<_> = fs::read_dir(dir.path().join(PLANS_DIR))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(files.len(), 1, "files = {files:?}");
    }

    #[test]
    fn archive_into_ignores_paths_outside_the_plan_dir() {
        let dir = tempfile::tempdir().unwrap();
        for bad in ["../x.plan.md", "/abs.plan.md", ".laji/rules/a.plan.md"] {
            let rel = archive_into(dir.path(), "run-5", "# 新计划", "draft", Some(bad)).unwrap();
            assert!(rel.starts_with(&format!("{PLANS_DIR}/")), "{bad} → {rel}");
        }
    }
}
