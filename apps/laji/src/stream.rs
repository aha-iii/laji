//! `StreamRun` 消费与终端交互：流式输出 assistant 文本、工具进度、审批提示、
//! Plan 决定（y / n / e）、子 agent 边界与 Todo 进度。
//!
//! 审批策略（客户端侧）：
//! - 服务端在 `--yes` 时不会发 `ApprovalRequested`；
//! - 收到请求且 stdin 是 TTY → 交互询问 `y / n / a`（a = 本 Run 内后续全部放行）；
//! - stdin 非 TTY（管道 / CI）→ 拒绝并提示使用 `--yes`，绝不静默放行。
//!
//! Plan 模式：`PlanProposed` 打印计划并询问 `y`（执行）/ `n`（放弃）/ `e`（用 `$EDITOR` 改后执行）；
//! `PlanResolved.continuation_run_id` 由调用方（`commands::run` / `chat`）接着订阅。
//!
//! 子 agent：父流只有 `SubagentStarted` / `SubagentFinished`；`--follow-subagents` 时在收到
//! `SubagentStarted` 后内联订阅子流（父 Run 此刻正等待子 Run，不会同时产生输出），子流内容缩进打到 stderr。

use std::future::Future;
use std::io::{IsTerminal, Write};
use std::pin::Pin;

use laji_protocol::v1::{
    run_event, ApproveToolRequest, DeltaKind, FilesChanged, PlanProposed, RunStatus,
    StreamRunRequest, TodoStatus, TodosUpdated,
};
use laji_protocol::AgentSessionClient;

use crate::client::RpcChannel;
use crate::render::{file_change_line, indent_block, summarize_args};

#[derive(Clone)]
pub struct StreamOptions {
    pub verbose: bool,
    /// 收到 `SubagentStarted` 时同时订阅子 Run 的事件流。
    pub follow_subagents: bool,
    /// 嵌套层级：0 = 用户直接发起的 Run（正文走 stdout）；≥ 1 = 子 Run（全部走 stderr 并缩进）。
    pub depth: usize,
}

pub struct StreamOutcome {
    pub status: RunStatus,
    pub error: Option<(String, String)>,
    /// Plan 批准后 daemon 创建的续接 Run；调用方应继续订阅它。
    pub continuation_run_id: Option<String>,
}

type FollowFuture<'a> =
    Pin<Box<dyn Future<Output = Result<StreamOutcome, Box<dyn std::error::Error>>> + 'a>>;

/// 消费事件流直到终态；返回终态、最后一个 RunError 与 Plan 续接 Run。
///
/// 返回装箱 future：`--follow-subagents` 时会在流内递归订阅子 Run。
pub fn follow_run<'a>(
    session: &'a mut AgentSessionClient<RpcChannel>,
    run_id: &'a str,
    opts: &'a StreamOptions,
) -> FollowFuture<'a> {
    Box::pin(follow_run_inner(session, run_id, opts))
}

async fn follow_run_inner(
    session: &mut AgentSessionClient<RpcChannel>,
    run_id: &str,
    opts: &StreamOptions,
) -> Result<StreamOutcome, Box<dyn std::error::Error>> {
    let mut stream = session
        .stream_run(StreamRunRequest {
            run_id: run_id.to_string(),
            after_event_seq: 0,
        })
        .await?
        .into_inner();

    let mut status = RunStatus::Unspecified;
    let mut error = None;
    let mut continuation_run_id = None;
    let mut approve_all = false;
    let mut out = TextPrinter::new(opts.depth);
    // 推理正文走 stderr（暗色、缩进），与 stdout 上的回答正文分离：管道消费 stdout 时不混入思考过程。
    let mut reasoning = ReasoningPrinter::new(opts.depth);
    let mut todos = TodoPrinter::new(opts.depth);
    let ind = indent(opts.depth);

    while let Some(evt) = stream.message().await? {
        match evt.payload {
            Some(run_event::Payload::AssistantDelta(d))
                if d.kind == DeltaKind::Reasoning as i32 =>
            {
                reasoning.write(&d.text_delta);
            }
            Some(run_event::Payload::AssistantDelta(d)) => {
                reasoning.close();
                out.write(&d.text_delta);
            }
            Some(run_event::Payload::ToolStarted(t)) => {
                reasoning.close();
                out.break_line();
                eprintln!(
                    "{ind}  ▸ {}  {}",
                    t.tool_name.trim_start_matches("builtin:"),
                    summarize_args(&t.tool_name, &t.arguments_json)
                );
            }
            Some(run_event::Payload::ToolFinished(t)) => {
                let mark = if t.ok { "✓" } else { "✗" };
                eprintln!(
                    "{ind}  {mark} {}ms  {} bytes  [{}]",
                    t.duration_ms,
                    t.output_bytes,
                    short_id(&t.call_id)
                );
                if opts.verbose || !t.ok {
                    let max_lines = if opts.verbose { 40 } else { 8 };
                    eprintln!("{}", indent_block(&t.output, max_lines));
                }
            }
            Some(run_event::Payload::ApprovalRequested(a)) => {
                out.break_line();
                let decision = if approve_all {
                    true
                } else {
                    match prompt_approval(&a).await {
                        Decision::Yes => true,
                        Decision::No => false,
                        Decision::Always => {
                            approve_all = true;
                            true
                        }
                    }
                };
                session
                    .approve_tool(ApproveToolRequest {
                        run_id: run_id.to_string(),
                        call_id: a.call_id,
                        approved: decision,
                        edited_plan: String::new(),
                        edited_arguments_json: String::new(),
                        question_answer: String::new(),
                        question_skipped: false,
                    })
                    .await?;
                eprintln!(
                    "{ind}  {}",
                    if decision {
                        "→ approved"
                    } else {
                        "→ denied"
                    }
                );
            }
            Some(run_event::Payload::PlanProposed(p)) => {
                reasoning.close();
                out.break_line();
                todos.finish();
                let decision = prompt_plan(&p).await;
                let (approved, edited_plan, label) = match decision {
                    PlanDecision::Approve => (true, String::new(), "→ plan approved"),
                    PlanDecision::Edit(text) => (true, text, "→ edited plan approved"),
                    PlanDecision::Reject => (false, String::new(), "→ plan rejected"),
                };
                session
                    .approve_tool(ApproveToolRequest {
                        run_id: run_id.to_string(),
                        call_id: p.call_id,
                        approved,
                        edited_plan,
                        edited_arguments_json: String::new(),
                        question_answer: String::new(),
                        question_skipped: false,
                    })
                    .await?;
                eprintln!("{ind}  {label}");
            }
            Some(run_event::Payload::PlanResolved(r)) => {
                if r.approved && !r.continuation_run_id.is_empty() {
                    eprintln!(
                        "{ind}[plan → executing in run {}{}]",
                        r.continuation_run_id,
                        if r.edited { " (edited)" } else { "" }
                    );
                    continuation_run_id = Some(r.continuation_run_id);
                }
            }
            Some(run_event::Payload::SubagentStarted(s)) => {
                reasoning.close();
                out.break_line();
                eprintln!(
                    "{ind}  ⤷ sub-agent {} ({}): {}",
                    short_id(&s.child_run_id),
                    s.kind,
                    crate::render::truncate(&s.task, 100)
                );
                if opts.follow_subagents {
                    let child_opts = StreamOptions {
                        depth: opts.depth + 1,
                        ..opts.clone()
                    };
                    // 父 Run 正在等待子 Run 的结果，此处内联订阅不会与父输出交错。
                    let child = follow_run(session, &s.child_run_id, &child_opts).await?;
                    if let Some((code, msg)) = child.error {
                        eprintln!("{ind}    [sub-agent error] {code}: {msg}");
                    }
                } else {
                    eprintln!(
                        "{ind}    (follow with: laji runs show {} · pass --follow-subagents to stream it here)",
                        s.child_run_id
                    );
                }
            }
            Some(run_event::Payload::SubagentFinished(s)) => {
                let st = RunStatus::try_from(s.status).unwrap_or(RunStatus::Unspecified);
                eprintln!(
                    "{ind}  ⤶ sub-agent {} {} ({} bytes returned)",
                    short_id(&s.child_run_id),
                    crate::render::status_name(st),
                    s.summary_len
                );
            }
            Some(run_event::Payload::TodosUpdated(t)) => {
                reasoning.close();
                out.break_line();
                todos.update(&t);
            }
            // 逐次的 FilesChanged 不单独打印（工具行已给出路径）；只在 Run 结束的汇总时列清单。
            Some(run_event::Payload::FilesChanged(f)) => {
                if f.is_summary {
                    out.break_line();
                    print_changed_files(&f);
                }
            }
            Some(run_event::Payload::Metrics(m)) => {
                reasoning.close();
                out.break_line();
                todos.finish();
                eprintln!(
                    "\n{ind}[metrics] in={} out={} tools={} wall={:.1}s",
                    m.input_tokens,
                    m.output_tokens,
                    m.tool_calls,
                    m.wall_ms as f64 / 1000.0
                );
            }
            Some(run_event::Payload::Error(e)) => {
                reasoning.close();
                out.break_line();
                eprintln!("\n{ind}[error] {}: {}", e.code, e.message);
                error = Some((e.code, e.message));
            }
            Some(run_event::Payload::StatusChanged(s)) => {
                reasoning.close();
                status = RunStatus::try_from(s.status).unwrap_or(RunStatus::Unspecified);
            }
            // 只出现在历史回放里（restore 发生在 Run 终结之后）。
            Some(run_event::Payload::CheckpointRestored(r)) => {
                eprintln!(
                    "{ind}  ↺ checkpoint {} restored: {} restored, {} deleted, {} skipped, {} failed  (undo: laji checkpoints restore {})",
                    r.checkpoint_id, r.restored, r.deleted, r.skipped, r.failed, r.undo_checkpoint_id
                );
            }
            Some(run_event::Payload::ContextCompacted(c)) => {
                eprintln!(
                    "{ind}  ⟳ context compacted: {} → {} tokens ({} → {} messages{})",
                    c.before_tokens,
                    c.after_tokens,
                    c.messages_before,
                    c.messages_after,
                    if c.summarized_by_model {
                        ""
                    } else {
                        ", fallback summary"
                    }
                );
            }
            Some(run_event::Payload::ModelFallback(f)) => {
                let from = if f.from_profile.is_empty() {
                    f.from_model.as_str()
                } else {
                    f.from_profile.as_str()
                };
                let to = if f.to_profile.is_empty() {
                    f.to_model.as_str()
                } else {
                    f.to_profile.as_str()
                };
                eprintln!("{ind}  ↪ model: {from} → {to}  ({})", f.reason);
            }
            // 工具被移出本轮可用集会静默削弱能力，不受 verbose 控制。
            Some(run_event::Payload::McpConnectorExcluded(m)) => {
                eprintln!(
                    "{ind}  ⊘ mcp {}: {} excluded ({})",
                    m.server, m.tool_name, m.reason
                );
            }
            // 下面两类是上下文诊断，正常运行时无需打扰输出。
            Some(run_event::Payload::ToolResultPruned(p)) => {
                if opts.verbose {
                    eprintln!(
                        "{ind}  ✂ {} pruned {} → {} chars",
                        short_id(&p.call_id),
                        p.chars_before,
                        p.chars_after
                    );
                }
            }
            Some(run_event::Payload::ContextBreakdown(c)) => {
                if opts.verbose {
                    eprintln!(
                        "{ind}  ◷ context {}/{} tokens ({:.0}%)",
                        c.request_pressure_tokens,
                        c.max_context_tokens,
                        c.pressure_ratio * 100.0
                    );
                }
            }
            // 增量输出只服务于 IDE 的实时终端面板；CLI 在 ToolFinished 一次性打印完整输出。
            Some(run_event::Payload::ToolOutputDelta(_)) => {}
            None => {}
            Some(_) => {}
        }
    }
    reasoning.close();
    todos.finish();
    out.break_line();
    Ok(StreamOutcome {
        status,
        error,
        continuation_run_id,
    })
}

fn indent(depth: usize) -> String {
    "    ".repeat(depth)
}

fn short_id(id: &str) -> &str {
    id.get(..8).unwrap_or(id)
}

/// 回答正文：深度 0 走 stdout 原样输出；子 Run 走 stderr 并按层级缩进（暗色）。
struct TextPrinter {
    depth: usize,
    at_line_start: bool,
}

impl TextPrinter {
    fn new(depth: usize) -> Self {
        Self {
            depth,
            at_line_start: true,
        }
    }

    fn write(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        if self.depth == 0 {
            print!("{text}");
            self.at_line_start = text.ends_with('\n');
            let _ = std::io::stdout().flush();
            return;
        }
        let prefix = format!("{}  │ ", indent(self.depth));
        let mut out = String::new();
        for (i, part) in text.split('\n').enumerate() {
            if i > 0 {
                out.push('\n');
                self.at_line_start = true;
            }
            if self.at_line_start && !part.is_empty() {
                out.push_str(&prefix);
                self.at_line_start = false;
            }
            out.push_str(part);
        }
        if dim() {
            eprint!("\x1b[2m{out}\x1b[0m");
        } else {
            eprint!("{out}");
        }
        let _ = std::io::stderr().flush();
    }

    /// 保证后续 stderr 输出从新行开始。
    fn break_line(&mut self) {
        if self.at_line_start {
            return;
        }
        if self.depth == 0 {
            println!();
        } else {
            eprintln!();
        }
        self.at_line_start = true;
    }
}

fn dim() -> bool {
    std::io::stderr().is_terminal() && std::env::var_os("NO_COLOR").is_none()
}

/// 推理正文的终端渲染：stderr、两格缩进、暗色（`NO_COLOR` 或非 TTY 时纯文本）。
/// 首次写入前打一行标题，遇到正文 / 工具 / 终态时收尾，保证与 stdout 输出不交错。
struct ReasoningPrinter {
    indent: String,
    open: bool,
    at_line_start: bool,
}

impl ReasoningPrinter {
    fn new(depth: usize) -> Self {
        Self {
            indent: indent(depth),
            open: false,
            at_line_start: false,
        }
    }

    fn write(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        let dim = dim();
        if !self.open {
            self.open = true;
            self.at_line_start = true;
            if dim {
                eprint!("\x1b[2m");
            }
            eprintln!("{}  ┌ thinking", self.indent);
        }
        let mut out = String::new();
        for (i, part) in text.split('\n').enumerate() {
            if i > 0 {
                out.push('\n');
                self.at_line_start = true;
            }
            if self.at_line_start && !part.is_empty() {
                out.push_str(&self.indent);
                out.push_str("  │ ");
                self.at_line_start = false;
            }
            out.push_str(part);
        }
        eprint!("{out}");
        let _ = std::io::stderr().flush();
    }

    fn close(&mut self) {
        if !self.open {
            return;
        }
        self.open = false;
        if !self.at_line_start {
            eprintln!();
        }
        eprintln!("{}  └", self.indent);
        if dim() {
            eprint!("\x1b[0m");
        }
        let _ = std::io::stderr().flush();
    }
}

/// Todo 进度：`[2/5] 当前进行中的条目`。TTY 上原地刷新同一行；非 TTY 每次更新各占一行。
struct TodoPrinter {
    indent: String,
    live: bool,
}

impl TodoPrinter {
    fn new(depth: usize) -> Self {
        Self {
            indent: indent(depth),
            live: false,
        }
    }

    fn update(&mut self, t: &TodosUpdated) {
        let done = t
            .todos
            .iter()
            .filter(|i| {
                matches!(
                    TodoStatus::try_from(i.status).unwrap_or(TodoStatus::Unspecified),
                    TodoStatus::Completed | TodoStatus::Cancelled
                )
            })
            .count();
        let current: Vec<&str> = t
            .todos
            .iter()
            .filter(|i| i.status == TodoStatus::InProgress as i32)
            .map(|i| i.content.as_str())
            .collect();
        let line = format!(
            "{}[todo {done}/{}] {}",
            self.indent,
            t.todos.len(),
            if current.is_empty() {
                if done == t.todos.len() {
                    "all done".to_string()
                } else {
                    "-".to_string()
                }
            } else {
                crate::render::truncate(&current.join("; "), 90)
            }
        );
        if std::io::stderr().is_terminal() {
            // 回到行首并清行，实现单行刷新。
            eprint!("\r\x1b[K{line}");
            self.live = true;
        } else {
            eprintln!("{line}");
        }
        let _ = std::io::stderr().flush();
    }

    /// 结束原地刷新（换行），后续输出不会覆盖进度行。
    fn finish(&mut self) {
        if self.live {
            eprintln!();
            self.live = false;
        }
    }
}

/// Run 结束时的「Changed files」清单与 checkpoint 提示。
fn print_changed_files(f: &FilesChanged) {
    eprintln!();
    eprintln!("[changed files] {}", f.files.len());
    for c in &f.files {
        eprintln!("  {}", file_change_line(c));
    }
    if !f.checkpoint_id.is_empty() {
        eprintln!(
            "checkpoint {}  (undo: laji checkpoints restore {})",
            f.checkpoint_id, f.checkpoint_id
        );
    }
}

enum Decision {
    Yes,
    No,
    Always,
}

enum PlanDecision {
    Approve,
    Reject,
    Edit(String),
}

/// 终端里一次审批最多展示的预览行数；daemon 已按 200 行截断，这里再收紧以适配屏幕。
const MAX_PREVIEW_LINES: usize = 120;

/// 仅在 stderr 是终端且未设 NO_COLOR 时上色；管道输出保持纯文本。
fn colorize_diff_line(line: &str) -> String {
    if !dim() {
        return line.to_string();
    }
    let code = if line.starts_with("+++") || line.starts_with("---") {
        "1" // bold
    } else if line.starts_with('+') {
        "32"
    } else if line.starts_with('-') {
        "31"
    } else if line.starts_with("@@") {
        "36"
    } else {
        return line.to_string();
    };
    format!("\x1b[{code}m{line}\x1b[0m")
}

async fn prompt_approval(a: &laji_protocol::v1::ToolApprovalRequested) -> Decision {
    eprintln!();
    eprintln!("  ┌ approval required: {}", a.tool_name);
    eprintln!("  │ {}", summarize_args(&a.tool_name, &a.arguments_json));
    if !a.preview.is_empty() {
        // daemon 侧已用工具自身逻辑算出 unified diff（与实际写入一致），直接展示。
        eprintln!("  │");
        for line in a.preview.lines().take(MAX_PREVIEW_LINES) {
            eprintln!("  │ {}", colorize_diff_line(line));
        }
        let total = a.preview.lines().count();
        if total > MAX_PREVIEW_LINES {
            eprintln!("  │ ... {} more lines", total - MAX_PREVIEW_LINES);
        }
        eprintln!("  │");
    } else if a.tool_name != "builtin:run_terminal" {
        // 无预览的写类工具（例如 MCP）：至少展示参数正文，避免只看到路径就放行。
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&a.arguments_json) {
            if let Some(content) = v.get("content").and_then(|c| c.as_str()) {
                eprintln!("{}", indent_block(content, 12).replace("    ", "  │   "));
            }
        }
    }
    eprintln!("  │ reason: {}", a.reason);

    if !std::io::stdin().is_terminal() {
        eprintln!("  └ stdin is not a terminal; denying. Use --yes to auto-approve or `laji approve <run_id> <call_id>` from another shell.");
        return Decision::No;
    }
    loop {
        eprint!("  └ approve? [y]es / [n]o / [a]lways for this run: ");
        let Some(line) = read_line().await else {
            return Decision::No;
        };
        match line.trim().to_ascii_lowercase().as_str() {
            "y" | "yes" => return Decision::Yes,
            "n" | "no" | "" => return Decision::No,
            "a" | "always" => return Decision::Always,
            _ => continue,
        }
    }
}

/// 打印计划并询问 y / n / e。非 TTY 一律拒绝（计划不能在无人确认下执行）。
async fn prompt_plan(p: &PlanProposed) -> PlanDecision {
    eprintln!();
    eprintln!("  ┌ plan proposed");
    for line in p.plan_markdown.lines() {
        eprintln!("  │ {line}");
    }
    if !std::io::stdin().is_terminal() {
        eprintln!("  └ stdin is not a terminal; rejecting the plan. Run interactively, or use `laji approve <run_id> {}` from another shell.", p.call_id);
        return PlanDecision::Reject;
    }
    loop {
        eprint!("  └ execute this plan? [y]es / [n]o / [e]dit in $EDITOR: ");
        let Some(line) = read_line().await else {
            return PlanDecision::Reject;
        };
        match line.trim().to_ascii_lowercase().as_str() {
            "y" | "yes" => return PlanDecision::Approve,
            "n" | "no" | "" => return PlanDecision::Reject,
            "e" | "edit" => match edit_in_editor(&p.plan_markdown).await {
                Ok(Some(text)) if text.trim() == p.plan_markdown.trim() => {
                    eprintln!("  (plan unchanged)");
                    return PlanDecision::Approve;
                }
                Ok(Some(text)) => return PlanDecision::Edit(text),
                Ok(None) => {
                    eprintln!("  (empty plan; not executing)");
                    return PlanDecision::Reject;
                }
                Err(e) => {
                    eprintln!("  editor failed: {e}");
                    continue;
                }
            },
            _ => continue,
        }
    }
}

/// 用 `$VISUAL` / `$EDITOR`（缺省 `vi`；Windows `notepad`）编辑临时文件并读回。
/// 返回 `None` = 用户清空了内容。
async fn edit_in_editor(initial: &str) -> Result<Option<String>, Box<dyn std::error::Error>> {
    let editor = std::env::var("VISUAL")
        .or_else(|_| std::env::var("EDITOR"))
        .unwrap_or_else(|_| {
            if cfg!(windows) {
                "notepad".to_string()
            } else {
                "vi".to_string()
            }
        });
    let path = std::env::temp_dir().join(format!("laji-plan-{}.md", std::process::id()));
    std::fs::write(&path, initial)?;
    let editor_path = path.clone();
    let status = tokio::task::spawn_blocking(move || {
        // 编辑器命令可能带参数（`code --wait`）：按空白切分，首段为程序。
        let mut parts = editor.split_whitespace();
        let program = parts.next().unwrap_or("vi").to_string();
        std::process::Command::new(program)
            .args(parts)
            .arg(&editor_path)
            .status()
    })
    .await??;
    let text = std::fs::read_to_string(&path)?;
    let _ = std::fs::remove_file(&path);
    if !status.success() {
        return Err(format!("editor exited with {status}").into());
    }
    Ok(if text.trim().is_empty() {
        None
    } else {
        Some(text)
    })
}

/// 阻塞读一行 stdin（放到 blocking 线程，避免卡住 tokio worker）。EOF 返回 None。
pub async fn read_line() -> Option<String> {
    tokio::task::spawn_blocking(|| {
        let mut s = String::new();
        match std::io::stdin().read_line(&mut s) {
            Ok(0) | Err(_) => None,
            Ok(_) => Some(s),
        }
    })
    .await
    .ok()
    .flatten()
}
