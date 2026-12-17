use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use laji_core::{
    current_run, resolve_in_workspace, AgentResult, ShellGuardSection, StreamLimits, Tool,
    ToolDefinition, ToolInterruptKind, ToolInvocationResult, ToolKind, WindowsShell,
};
use serde::Deserialize;
use tokio::io::{AsyncReadExt, BufReader};
use tokio::process::Command;
use tokio::time::timeout;

use crate::glob::GlobTool;
use crate::grep::GrepTool;
use crate::read_file::ReadFileTool;
use crate::shell_guard::{evaluate as evaluate_shell_guard, redirect_tool_call, ShellGuardVerdict};
use crate::stream_output::ToolOutputSink;
use crate::{err_output, ok_output, parse_args};

/// 默认 / 最大超时（毫秒）。上限防止模型传入超长值绕过 Run wall budget。
const DEFAULT_TIMEOUT_MS: u64 = 120_000;
const MAX_TIMEOUT_MS: u64 = 600_000;
/// 超时下限：小于 1 s 的值几乎必然只测到进程启动开销。
const MIN_TIMEOUT_MS: u64 = 1_000;
/// 检测到 OAuth/密码等交互等待后，无新输出超过此毫秒则强杀（可被 `[tools.shell]` 覆盖）。
const DEFAULT_IDLE_PROMPT_TIMEOUT_MS: u64 = 45_000;
/// 直接子进程退出后等管道 EOF 的宽限期：孙进程持有管道写端时 EOF 不会到来，
/// 无限等待会让工具挂到外层强杀、CancelTool 失效（见 `WaitOutcome::Exited` 处理）。
const EXIT_DRAIN_GRACE: Duration = Duration::from_secs(5);

/// Win32 `CREATE_NO_WINDOW`：子进程不分配新控制台窗口。daemon 以无窗口方式常驻时，
/// 每次 `run_terminal` 弹出 conhost 窗口既干扰用户，也会在 stdio 重定向下出现焦点抢占。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// `builtin:run_terminal`。
///
/// | 平台 | 调用形态 |
/// |------|----------|
/// | Unix | `sh -lc <command>` |
/// | Windows（默认） | `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command <wrapped>` |
/// | Windows（`[tools.shell] windows = "cmd"`） | `cmd.exe /D /S /C "<command>"` |
///
/// 两个平台的语义一致：stdin 关闭、超时 kill、注入 `NERVE_AGENT=1` / `CI=1` / `TERM=dumb` / `NO_COLOR=1`。
///
/// 超时终止在两个平台都级联到 shell 拉起的子进程：Unix 依赖 `kill_on_drop`（进程组），
/// Windows 把 shell 放进 Job Object 并置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`，
/// 句柄关闭时整棵进程树被终止（见 [`job`]）。
#[derive(Debug, Clone)]
pub struct RunTerminalTool {
    /// 来自 `config.toml [tools.shell].windows`；Unix 上忽略。
    pub windows_shell: WindowsShell,
    /// 来自 `config.toml [tools.shell_guard]`。
    pub shell_guard: ShellGuardSection,
    /// 来自 `[tools.shell].default_timeout_ms`；模型未传 `timeout_ms` 时使用。
    pub default_timeout_ms: u64,
    /// 来自 `[tools.shell].idle_prompt_timeout_ms`；0 = 禁用交互等待空闲超时。
    pub idle_prompt_timeout_ms: u64,
}

impl Default for RunTerminalTool {
    fn default() -> Self {
        Self::new(WindowsShell::default())
    }
}

impl RunTerminalTool {
    pub fn new(windows_shell: WindowsShell) -> Self {
        Self {
            windows_shell,
            shell_guard: ShellGuardSection::default(),
            default_timeout_ms: DEFAULT_TIMEOUT_MS,
            idle_prompt_timeout_ms: DEFAULT_IDLE_PROMPT_TIMEOUT_MS,
        }
    }

    pub fn with_shell_guard(mut self, guard: ShellGuardSection) -> Self {
        self.shell_guard = guard;
        self
    }

    pub fn with_shell_timeouts(
        mut self,
        default_timeout_ms: u64,
        idle_prompt_timeout_ms: u64,
    ) -> Self {
        self.default_timeout_ms = default_timeout_ms.max(MIN_TIMEOUT_MS);
        self.idle_prompt_timeout_ms = idle_prompt_timeout_ms;
        self
    }
}

#[derive(Deserialize)]
struct Args {
    command: String,
    /// Optional human-readable one-liner ("what this command does"); surfaced by the UI
    /// as the activity-row tail. Purely additive — never read by execution logic.
    #[serde(default)]
    #[allow(dead_code)]
    description: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

const REDIRECT_NOTE: &str = "(host redirected shell read/search to a dedicated tool; use `builtin:read_file` / `builtin:grep` / `builtin:glob` directly next time)\n\n";

async fn invoke_builtin_redirect(
    tool: &str,
    args_json: &str,
    workspace: &Path,
) -> AgentResult<ToolInvocationResult> {
    let result = match tool {
        "builtin:read_file" => ReadFileTool::default().invoke(args_json, workspace).await,
        "builtin:grep" => GrepTool.invoke(args_json, workspace).await,
        "builtin:glob" => GlobTool.invoke(args_json, workspace).await,
        other => Ok(err_output(format!(
            "internal redirect to unknown tool: {other}"
        ))),
    }?;
    if result.ok {
        Ok(ToolInvocationResult {
            ok: true,
            output_bytes: (REDIRECT_NOTE.len() + result.output.len()) as u32,
            output: format!("{REDIRECT_NOTE}{}", result.output),
        })
    } else {
        Ok(result)
    }
}

/// 平台 shell 说明，进入工具描述让模型知道该写哪种语法。
fn shell_description(shell: WindowsShell) -> &'static str {
    if cfg!(windows) {
        match shell {
            WindowsShell::PowerShell => "Windows PowerShell (`powershell -Command`)",
            WindowsShell::Cmd => "Windows cmd.exe (`cmd /C`)",
        }
    } else {
        "POSIX shell (`sh -lc`)"
    }
}

#[async_trait]
impl Tool for RunTerminalTool {
    fn name(&self) -> &str {
        "builtin:run_terminal"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: format!(
                "Run a command in {} with cwd inside the workspace. Returns exit code, stdout and stderr. Commands are killed on timeout (default 120s). Never use interactive commands. Always pass `description`: one short sentence on what the command does (shown in the UI). Execution only — builds, tests, lint, git, package runners, env probes; piping output is fine (`npm run build 2>&1 | Select-Object -Last 40`). A statement whose LEADING command is `cat`/`type`/`Get-Content`/`head`/`tail`/`sed -n`/`grep`/`rg`/`findstr`/`find`/`Get-ChildItem`/`Select-String` is a read — use `builtin:read_file`, `builtin:grep`, or `builtin:glob` instead; the host rewrites or rejects those.",
                shell_description(self.windows_shell)
            ),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "command": { "type": "string" },
                    "description": { "type": "string", "description": "One short active-voice sentence saying what this command does (e.g. 'Rebuild the daemon so the config change takes effect'). Shown next to the command in the UI." },
                    "cwd": { "type": "string", "description": "Relative to workspace root (default: root)" },
                    "timeout_ms": { "type": "integer", "description": "Default 120000, max 600000" }
                },
                "required": ["command"]
            }),
            kind: ToolKind::Execute,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: Args = parse_args(arguments_json)?;
        if args.command.trim().is_empty() {
            return Ok(err_output("command must not be empty"));
        }
        match evaluate_shell_guard(&args.command, &self.shell_guard) {
            ShellGuardVerdict::Allow => {}
            ShellGuardVerdict::Deny { message } => return Ok(err_output(message)),
            redirect => {
                if let Some((tool, json)) = redirect_tool_call(&redirect) {
                    return invoke_builtin_redirect(tool, &json, workspace).await;
                }
            }
        }
        let cwd = match &args.cwd {
            Some(c) => resolve_in_workspace(workspace, c)?,
            None => workspace.to_path_buf(),
        };
        if !cwd.is_dir() {
            return Ok(err_output(format!(
                "cwd {} is not a directory",
                cwd.display()
            )));
        }
        let timeout_ms = args
            .timeout_ms
            .unwrap_or(self.default_timeout_ms)
            .clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
        let idle_prompt_timeout_ms = self.idle_prompt_timeout_ms;

        let run_ctx = current_run();
        let sandbox_bwrap = run_ctx.as_ref().map(|c| c.sandbox_bwrap).unwrap_or(false);
        let sandbox_net_isolated = run_ctx
            .as_ref()
            .map(|c| c.sandbox_net_isolated)
            .unwrap_or(false);
        let sandbox_docker = run_ctx.as_ref().and_then(|c| c.sandbox_docker.clone());
        let sandbox_seatbelt = run_ctx.as_ref().and_then(|c| c.sandbox_seatbelt.clone());
        let sandbox_extra_writable: Vec<std::path::PathBuf> = run_ctx
            .as_ref()
            .map(|c| c.sandbox_extra_writable.clone())
            .unwrap_or_default();
        #[cfg(not(windows))]
        if sandbox_bwrap && !bwrap_available() {
            return Ok(err_output(
                "linux_bwrap sandbox requires `bwrap` on PATH; install bubblewrap or set [runtime.subagent].sandbox=none",
            ));
        }
        #[cfg(not(windows))]
        if sandbox_docker.is_some() && !docker_cli_available() {
            return Ok(err_output(
                "docker_exec sandbox requires `docker` on PATH; install Docker or set [runtime.subagent].sandbox=none",
            ));
        }
        let mut cmd = shell_command(
            &args.command,
            self.windows_shell,
            workspace,
            sandbox_bwrap,
            sandbox_net_isolated,
            sandbox_docker.as_deref(),
            sandbox_seatbelt.as_deref(),
            &sandbox_extra_writable,
        );
        cmd.current_dir(&cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // 超时后 drop child 即杀进程（Unix SIGKILL / Windows TerminateProcess），
            // 否则孤儿进程会一直占用 cwd 与 CPU。
            .kill_on_drop(true)
            .env("NERVE_AGENT", "1")
            .env("CI", "1")
            .env("TERM", "dumb")
            .env("NO_COLOR", "1")
            // 防止开发态 Laji 进程的 Vite/Electron URL 泄漏给子命令启动的其它 Electron 应用（如 T3 Code / VS Code）。
            .env_remove("VITE_DEV_SERVER_URL")
            .env_remove("ELECTRON_RENDERER_URL");

        // Windows 的 Low Integrity 沙箱：令牌必须在**进程创建时**生效，`tokio::process::Command`
        // 拿不到自定义令牌，所以这条路径直接走 CreateProcessAsUserW。
        #[cfg(windows)]
        let confine = run_ctx
            .as_ref()
            .map(|c| c.sandbox_windows_confine)
            .unwrap_or(false);
        #[cfg(windows)]
        let mut child = if confine {
            let (program, args_line) = confined_program_args(&args.command, self.windows_shell);
            match crate::sandbox::windows_confined::spawn(
                &program,
                &args_line,
                &cwd,
                &[
                    ("NERVE_AGENT", "1"),
                    ("CI", "1"),
                    ("TERM", "dumb"),
                    ("NO_COLOR", "1"),
                ],
            ) {
                Ok(c) => ShellChild::Confined(c),
                Err(e) => return Ok(err_output(format!("failed to start sandboxed shell: {e}"))),
            }
        } else {
            match cmd.spawn() {
                Ok(c) => ShellChild::Plain(c),
                Err(e) => return Ok(err_output(format!("failed to start shell: {e}"))),
            }
        };
        #[cfg(not(windows))]
        let mut child = match cmd.spawn() {
            Ok(c) => ShellChild::Plain(c),
            Err(e) => return Ok(err_output(format!("failed to start shell: {e}"))),
        };
        // Windows：把 shell 收进 Job Object，超时路径（本作用域结束时 job 句柄关闭）
        // 连同它拉起的子进程一起终止。Unix 无需处理：kill_on_drop 已覆盖进程组。
        #[cfg(windows)]
        let sandbox_job = run_ctx
            .as_ref()
            .map(|c| c.sandbox_windows_job)
            .unwrap_or(false);
        #[cfg(windows)]
        let _job = if sandbox_job {
            job::attach_sandbox(child.raw_handle())
        } else {
            job::attach(child.raw_handle())
        };

        let stdout_buf = Arc::new(Mutex::new(String::new()));
        let stderr_buf = Arc::new(Mutex::new(String::new()));
        let stdout_acc = stdout_buf.clone();
        let stderr_acc = stderr_buf.clone();
        let last_activity = Arc::new(AtomicU64::new(unix_now_ms()));
        // 转后台后置位：pipe task 继续读（否则关闭管道读端会让后台进程写 stdout 时
        // 收到 EPIPE / ERROR_BROKEN_PIPE 而夭折），但不再累积、不再推增量。
        let detached = Arc::new(AtomicBool::new(false));

        // 必须在 spawn 之前捕获：Run 上下文存在 tokio task-local 里，而 task-local
        // 不会被 spawn 出的子任务继承，在 pipe task 内读只会拿到 None。
        let sink = ToolOutputSink::capture();

        let stdout = child.take_stdout();
        let stderr = child.take_stderr();
        let activity_stdout = last_activity.clone();
        let mut stdout_task = stdout.map(|out| {
            tokio::spawn(stream_pipe(
                out,
                None,
                stdout_acc,
                detached.clone(),
                sink.clone(),
                Some(activity_stdout),
            ))
        });
        let activity_stderr = last_activity.clone();
        let mut stderr_task = stderr.map(|err| {
            tokio::spawn(stream_pipe(
                err,
                Some("stderr"),
                stderr_acc,
                detached.clone(),
                sink.clone(),
                Some(activity_stderr),
            ))
        });

        // 三路等待：进程退出 / 超时 / 工具级中断（CancelTool）。
        // 无 Run 上下文时 wait_tool_interrupt 永远 pending，退化为原来的两路语义。
        let wait_outcome = {
            let interrupt = async {
                match &run_ctx {
                    Some(ctx) => ctx.wait_tool_interrupt().await,
                    None => std::future::pending().await,
                }
            };
            tokio::pin!(interrupt);
            let idle_watch = watch_idle_prompt_timeout(
                last_activity.clone(),
                stdout_buf.clone(),
                stderr_buf.clone(),
                idle_prompt_timeout_ms,
            );
            tokio::pin!(idle_watch);
            tokio::select! {
                r = timeout(Duration::from_millis(timeout_ms), child.wait()) => match r {
                    Err(_) => WaitOutcome::TimedOut,
                    Ok(inner) => WaitOutcome::Exited(inner),
                },
                kind = &mut interrupt => WaitOutcome::Interrupted(kind),
                () = &mut idle_watch => WaitOutcome::IdlePromptTimedOut,
            }
        };

        match wait_outcome {
            WaitOutcome::TimedOut => {
                let _ = child.kill().await;
                if let Some(t) = stdout_task.take() {
                    t.abort();
                }
                if let Some(t) = stderr_task.take() {
                    t.abort();
                }
                return Ok(err_output(format!(
                    "command timed out after {timeout_ms} ms and was killed: {}",
                    args.command
                )));
            }
            WaitOutcome::IdlePromptTimedOut => {
                let _ = child.kill().await;
                if let Some(t) = stdout_task.take() {
                    t.abort();
                }
                if let Some(t) = stderr_task.take() {
                    t.abort();
                }
                let idle_ms = idle_prompt_timeout_ms;
                return Ok(err_output(format!(
                    "command stopped after {idle_ms} ms with no output while waiting for interactive input (browser login / password / stdin). Shell cannot complete OAuth or other interactive prompts — authenticate separately, then retry: {}",
                    args.command
                )));
            }
            WaitOutcome::Interrupted(ToolInterruptKind::Kill) => {
                let _ = child.kill().await;
                // 与超时路径一致地 abort 而不是 await：孙进程可能继承了管道写端，
                // 杀掉 shell 不保证读端立刻 EOF，await 会挂住整个 Run。
                if let Some(t) = stdout_task.take() {
                    t.abort();
                }
                if let Some(t) = stderr_task.take() {
                    t.abort();
                }
                // ok 而非 err：用户主动停止不是失败，Run 要继续下一步。
                let mut combined = String::from("(stopped by user)\n");
                append_captured(&mut combined, &stdout_buf, &stderr_buf);
                return Ok(ok_output(combined));
            }
            WaitOutcome::Interrupted(ToolInterruptKind::Background) => {
                detached.store(true, Ordering::Relaxed);
                let mut combined =
                    String::from("(moved to background; the command keeps running)\n");
                append_captured(&mut combined, &stdout_buf, &stderr_buf);
                // Windows：放弃 job 句柄所有权，否则本作用域结束时 KILL_ON_JOB_CLOSE
                // 会连同后台进程一起终止。代价是句柄泄漏到 daemon 退出为止。
                #[cfg(windows)]
                if let Some(j) = _job {
                    j.leak();
                }
                // `kill_on_drop(true)` 会在 Child 被 drop 时终止进程，所以不能让它在这里
                // 析构；移交给游离 task 里 wait()，进程既不被提前杀掉，退出后也能被回收
                // （mem::forget 则会留下僵尸进程 / 未关闭句柄）。
                tokio::spawn(async move {
                    let _ = child.wait().await;
                });
                return Ok(ok_output(combined));
            }
            WaitOutcome::Exited(Err(e)) => {
                if let Some(t) = stdout_task.take() {
                    t.abort();
                }
                if let Some(t) = stderr_task.take() {
                    t.abort();
                }
                return Ok(err_output(format!("failed to run shell: {e}")));
            }
            WaitOutcome::Exited(Ok(status)) => {
                // 等 pipe task 排干剩余输出，但只等一个宽限期：直接 await 会永远挂住——
                // 孙进程（如 `Start-Process` 拉起的服务器）经 Windows 句柄继承持有管道写端，
                // 直接子进程退出后 EOF 不会到来；此时已离开下方 select!，CancelTool 的
                // 中断无人消费，只能靠外层 TOOL_INVOKE_TIMEOUT 强杀（表现为按钮"没用"）。
                // 宽限期内 EOF 正常到达（常规前台命令）则零额外等待。
                let drain = async {
                    if let Some(t) = stdout_task.take() {
                        let _ = t.await;
                    }
                    if let Some(t) = stderr_task.take() {
                        let _ = t.await;
                    }
                };
                if timeout(EXIT_DRAIN_GRACE, drain).await.is_err() {
                    if let Some(t) = stdout_task.take() {
                        t.abort();
                    }
                    if let Some(t) = stderr_task.take() {
                        t.abort();
                    }
                }

                let stdout = stdout_buf.lock().map(|g| g.clone()).unwrap_or_default();
                let stderr = stderr_buf.lock().map(|g| g.clone()).unwrap_or_default();
                let code = status.code().unwrap_or(-1);
                let mut combined = format!("exit_code={code}\n");
                if !stdout.trim().is_empty() {
                    combined.push_str("--- stdout ---\n");
                    combined.push_str(&stdout);
                    if !stdout.ends_with('\n') {
                        combined.push('\n');
                    }
                }
                if !stderr.trim().is_empty() {
                    combined.push_str("--- stderr ---\n");
                    combined.push_str(&stderr);
                }
                if status.success() {
                    Ok(ok_output(combined))
                } else {
                    Ok(err_output(combined))
                }
            }
        }
    }
}

/// `invoke` 三路等待的结果。`Exited` 内层是 `child.wait()` 的 IO 结果。
/// `invoke` 三路等待的结果。`Exited` 内层是 `child.wait()` 的 IO 结果。
enum WaitOutcome {
    Exited(std::io::Result<std::process::ExitStatus>),
    TimedOut,
    IdlePromptTimedOut,
    Interrupted(ToolInterruptKind),
}

fn unix_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// stderr/stdout 暗示进程在等人工交互（OAuth 浏览器、密码、stdin）。
fn output_suggests_interactive_wait(combined: &str) -> bool {
    let lower = combined.to_ascii_lowercase();
    [
        "[auth-broker]",
        "keycloak",
        "opening browser",
        "open browser",
        "please visit",
        "若浏览器",
        "password:",
        "passphrase",
        "press any key",
        "waiting for authentication",
        "oauth",
        "device code",
        "verification code",
        "waiting for input",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

async fn watch_idle_prompt_timeout(
    last_activity: Arc<AtomicU64>,
    stdout: Arc<Mutex<String>>,
    stderr: Arc<Mutex<String>>,
    idle_ms: u64,
) {
    if idle_ms == 0 {
        std::future::pending::<()>().await;
        return;
    }
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let now = unix_now_ms();
        let last = last_activity.load(Ordering::Relaxed);
        if now.saturating_sub(last) < idle_ms {
            continue;
        }
        let so = stdout.lock().map(|g| g.clone()).unwrap_or_default();
        let se = stderr.lock().map(|g| g.clone()).unwrap_or_default();
        if output_suggests_interactive_wait(&format!("{so}{se}")) {
            break;
        }
    }
}

/// 把中断发生前已捕获到的输出附加到返回文本，便于用户看到命令停在哪。
fn append_captured(out: &mut String, stdout: &Arc<Mutex<String>>, stderr: &Arc<Mutex<String>>) {
    let so = stdout.lock().map(|g| g.clone()).unwrap_or_default();
    let se = stderr.lock().map(|g| g.clone()).unwrap_or_default();
    if !so.trim().is_empty() {
        out.push_str("--- stdout ---\n");
        out.push_str(&so);
        if !so.ends_with('\n') {
            out.push('\n');
        }
    }
    if !se.trim().is_empty() {
        out.push_str("--- stderr ---\n");
        out.push_str(&se);
    }
}

/// 逐字节转发一个管道（单行有字节上限，避免 `read_line` 一次性分配超大 buffer）。
/// `detached` 置位后（命令已转后台）继续读以免写端拿到 EPIPE，
/// 但不再累积到本次调用的缓冲区，也不再推送增量：该 tool call 的时间线已经结束。
async fn stream_pipe<R: tokio::io::AsyncRead + Unpin>(
    reader: R,
    section: Option<&'static str>,
    acc: Arc<Mutex<String>>,
    detached: Arc<AtomicBool>,
    sink: Option<ToolOutputSink>,
    last_activity: Option<Arc<AtomicU64>>,
) {
    let limits = current_run()
        .map(|r| r.stream_limits())
        .unwrap_or_else(StreamLimits::default_limits);
    let max_line = limits.max_terminal_line_bytes.max(1024);
    let mut reader = BufReader::new(reader);
    let mut scratch = [0u8; 8192];
    let mut line_buf: Vec<u8> = Vec::new();
    let mut section_header_sent = false;
    let mut skipping_long_line = false;

    loop {
        let n = match reader.read(&mut scratch).await {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => break,
        };
        for &b in &scratch[..n] {
            if b == b'\n' {
                if !skipping_long_line {
                    line_buf.push(b'\n');
                    forward_line(
                        &line_buf,
                        section,
                        &mut section_header_sent,
                        &acc,
                        &sink,
                        &detached,
                        last_activity.as_ref(),
                    );
                }
                line_buf.clear();
                skipping_long_line = false;
                continue;
            }
            if skipping_long_line {
                continue;
            }
            if line_buf.len() >= max_line {
                forward_line(
                    &line_buf,
                    section,
                    &mut section_header_sent,
                    &acc,
                    &sink,
                    &detached,
                    last_activity.as_ref(),
                );
                line_buf.clear();
                skipping_long_line = true;
                continue;
            }
            line_buf.push(b);
        }
    }
    if !line_buf.is_empty() && !skipping_long_line {
        forward_line(
            &line_buf,
            section,
            &mut section_header_sent,
            &acc,
            &sink,
            &detached,
            last_activity.as_ref(),
        );
    }
}

/// Decode one pipe chunk for display + model context. Windows console tools often emit GBK/GB18030.
fn decode_terminal_bytes(bytes: &[u8]) -> String {
    let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    if bytes.is_empty() {
        return String::new();
    }
    if std::str::from_utf8(bytes).is_ok() {
        // SAFETY: checked above.
        return unsafe { std::str::from_utf8_unchecked(bytes) }.to_string();
    }
    #[cfg(windows)]
    {
        let (decoded, _, _) = encoding_rs::GB18030.decode(bytes);
        return decoded.into_owned();
    }
    #[cfg(not(windows))]
    {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

fn forward_line(
    bytes: &[u8],
    section: Option<&'static str>,
    section_header_sent: &mut bool,
    acc: &Arc<Mutex<String>>,
    sink: &Option<ToolOutputSink>,
    detached: &Arc<AtomicBool>,
    last_activity: Option<&Arc<AtomicU64>>,
) {
    if detached.load(Ordering::Relaxed) {
        return;
    }
    if let Some(activity) = last_activity {
        activity.store(unix_now_ms(), Ordering::Relaxed);
    }
    let text = decode_terminal_bytes(bytes);
    let mut chunk = String::new();
    if let Some(label) = section {
        if !*section_header_sent {
            chunk.push_str(&format!("--- {label} ---\n"));
            *section_header_sent = true;
        }
    }
    chunk.push_str(&text);
    if let Some(s) = sink {
        s.push(&chunk);
    }
    if let Ok(mut g) = acc.lock() {
        g.push_str(&text);
    }
}

/// Unix：`sh -lc <command>`；子 Run 且 `RunContext.sandbox_bwrap` 时用 bwrap 包装。
#[cfg(not(windows))]
fn docker_cli_available() -> bool {
    std::process::Command::new("docker")
        .arg("info")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(not(windows))]
fn shell_command(
    command: &str,
    _shell: WindowsShell,
    workspace: &Path,
    sandbox_bwrap: bool,
    sandbox_net_isolated: bool,
    sandbox_docker: Option<&str>,
    sandbox_seatbelt: Option<&str>,
    sandbox_extra_writable: &[std::path::PathBuf],
) -> Command {
    if let Some(container) = sandbox_docker {
        return docker_exec_command(container, command);
    }
    if sandbox_bwrap {
        return bwrap_shell_command(
            command,
            workspace,
            sandbox_net_isolated,
            sandbox_extra_writable,
        );
    }
    if let Some(profile) = sandbox_seatbelt {
        return seatbelt_shell_command(profile, command);
    }
    let mut cmd = Command::new("sh");
    cmd.arg("-lc").arg(line_buffered_shell(command));
    cmd
}

#[cfg(not(windows))]
fn seatbelt_shell_command(profile: &str, command: &str) -> Command {
    let mut cmd = Command::new("/usr/bin/sandbox-exec");
    cmd.arg("-p")
        .arg(profile)
        .arg("sh")
        .arg("-lc")
        .arg(line_buffered_shell(command));
    cmd
}

#[cfg(not(windows))]
fn docker_exec_command(container: &str, command: &str) -> Command {
    let mut cmd = Command::new("docker");
    cmd.arg("exec")
        .arg(container)
        .arg("sh")
        .arg("-lc")
        .arg(line_buffered_shell(command));
    cmd
}

#[cfg(not(windows))]
pub(crate) fn bwrap_available() -> bool {
    std::process::Command::new("sh")
        .arg("-lc")
        .arg("command -v bwrap")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

#[cfg(not(windows))]
fn bwrap_shell_command(
    command: &str,
    workspace: &Path,
    unshare_net: bool,
    extra_writable: &[std::path::PathBuf],
) -> Command {
    let bwrap = std::process::Command::new("sh")
        .arg("-lc")
        .arg("command -v bwrap")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| {
            String::from_utf8(o.stdout)
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "bwrap".into());
    let ws = workspace.to_string_lossy();
    let inner = line_buffered_shell(command);
    let mut cmd = Command::new(&bwrap);
    cmd.arg("--die-with-parent")
        .arg("--unshare-pid")
        .arg("--unshare-ipc");
    if unshare_net {
        cmd.arg("--unshare-net");
    }
    cmd.arg("--ro-bind")
        .arg("/")
        .arg("/")
        .arg("--tmpfs")
        .arg("/tmp")
        .arg("--bind")
        .arg(workspace.as_os_str())
        .arg(ws.as_ref());
    // 额外可写目录：先按只读根绑定过，这里用 --bind 覆盖同一路径，
    // 与 Seatbelt 的 `(subpath ...)` 放开保持同一份清单。
    for dir in extra_writable {
        if !dir.is_absolute() {
            continue;
        }
        let p = dir.to_string_lossy();
        cmd.arg("--bind").arg(dir.as_os_str()).arg(p.as_ref());
    }
    cmd.arg("--dev")
        .arg("/dev")
        .arg("--proc")
        .arg("/proc")
        .arg("sh")
        .arg("-lc")
        .arg(inner);
    cmd
}

#[cfg(not(windows))]
fn line_buffered_shell(command: &str) -> String {
    format!(
        "if command -v stdbuf >/dev/null 2>&1; then exec stdbuf -oL -eL sh -c {cmd}; else exec sh -c {cmd}; fi",
        cmd = shell_single_quote(command)
    )
}

#[cfg(not(windows))]
fn shell_single_quote(command: &str) -> String {
    format!("'{}'", command.replace('\'', "'\\''"))
}

/// Windows：按配置选择 PowerShell 或 cmd；bwrap 仅 Linux/WSL，此处忽略。
#[cfg(windows)]
fn shell_command(
    command: &str,
    shell: WindowsShell,
    _workspace: &Path,
    _sandbox_bwrap: bool,
    _sandbox_net_isolated: bool,
    _sandbox_docker: Option<&str>,
    _sandbox_seatbelt: Option<&str>,
    _sandbox_extra_writable: &[std::path::PathBuf],
) -> Command {
    let mut cmd = match shell {
        WindowsShell::PowerShell => {
            let mut c = Command::new(system_executable(
                r"System32\WindowsPowerShell\v1.0\powershell.exe",
            ));
            c.arg("-NoProfile")
                .arg("-NonInteractive")
                .arg("-ExecutionPolicy")
                .arg("Bypass")
                .arg("-Command")
                .arg(powershell_script(command));
            c
        }
        WindowsShell::Cmd => {
            let mut c = Command::new(system_executable(r"System32\cmd.exe"));
            // `/S` 让 cmd 只剥掉最外层引号，命令里的引号按原样交给被调用程序；
            // 用 raw_arg 绕过 std 的参数转义，否则内层引号会被再包一层。
            c.raw_arg(format!("/D /S /C \"{command}\""));
            c
        }
    };
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

/// `%SystemRoot%\<relative>` 存在时用绝对路径，否则回退到文件名按 `PATH` 查找。
/// daemon 可能由 IDE / 服务以裁剪过的 `PATH` 拉起，System32 不一定在其中。
#[cfg(windows)]
fn system_executable(relative: &str) -> std::path::PathBuf {
    if let Ok(root) = std::env::var("SystemRoot") {
        let full = std::path::PathBuf::from(root).join(relative);
        if full.is_file() {
            return full;
        }
    }
    std::path::PathBuf::from(
        Path::new(relative)
            .file_name()
            .unwrap_or_else(|| std::ffi::OsStr::new(relative)),
    )
}

/// PowerShell `-Command` 的退出码规则不稳定（Windows PowerShell 5.1 只在最后一条是原生程序时
/// 透传 `$LASTEXITCODE`，cmdlet 失败时可能仍返回 0）。包一层显式映射：
/// 原生程序退出码优先，其次 `$?` 为 false 时返回 1，否则 0。
#[cfg(windows)]
fn powershell_script(command: &str) -> String {
    format!(
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); \
         $OutputEncoding = [Console]::OutputEncoding; \
         $ErrorActionPreference = 'Continue'; $LASTEXITCODE = 0; {command}\n\
         if ($LASTEXITCODE -ne 0) {{ exit $LASTEXITCODE }} elseif (-not $?) {{ exit 1 }} else {{ exit 0 }}"
    )
}

/// Windows 的进程级联终止：把 shell 放进 Job Object 并设 `KILL_ON_JOB_CLOSE`，
/// 句柄关闭（超时返回、或工具调用结束）时 job 内所有进程一并被终止。
///
/// Windows 没有 Unix 的进程组语义：`TerminateProcess`（`kill_on_drop`）只结束 shell
/// 本身，它 `Start-Process` 拉起的子进程会变成孤儿并继续占用 cwd 与 CPU。
#[cfg(windows)]
mod job {
    use std::mem::size_of;

    use tokio::process::Child;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_ACTIVE_PROCESS, JOB_OBJECT_LIMIT_JOB_MEMORY,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    /// job 句柄的所有者；drop 即关闭句柄，从而终止 job 内的进程树。
    pub struct Job(HANDLE);

    impl Drop for Job {
        fn drop(&mut self) {
            // 句柄由 CreateJobObjectW 创建且只此一份所有权。
            unsafe { CloseHandle(self.0) };
        }
    }

    impl Job {
        /// 放弃句柄所有权，使 `KILL_ON_JOB_CLOSE` 不再在本作用域结束时触发。
        ///
        /// 仅用于「命令转后台」：进程树需要活过本次工具调用。代价是句柄泄漏到 daemon
        /// 退出为止，届时系统关闭句柄仍会终止残留进程 —— 即后台命令的生命周期上界是
        /// daemon 进程，与 Unix 侧（reaper task 随运行时关闭而 drop child）一致。
        pub fn leak(self) {
            std::mem::forget(self);
        }
    }

    /// 把 `child` 收进新建的 job。
    ///
    /// 返回 `None` 表示未能建立级联（拿不到进程句柄或 Win32 调用失败，例如宿主已在
    /// 不允许嵌套 job 的 job 内）。级联是加固项：失败时退化为只终止 shell 本身
    /// （`kill_on_drop`），不让工具调用因此失败。
    pub fn attach(raw: Option<std::os::windows::io::RawHandle>) -> Option<Job> {
        attach_with_limits(raw, false)
    }

    /// 子 agent `sandbox=windows_job`：级联终止 + 进程数 / 内存上限。
    pub fn attach_sandbox(raw: Option<std::os::windows::io::RawHandle>) -> Option<Job> {
        attach_with_limits(raw, true)
    }

    fn attach_with_limits(raw: Option<std::os::windows::io::RawHandle>, restricted: bool) -> Option<Job> {
        let process = raw? as HANDLE;
        // SAFETY: `process` 来自存活的 Child；info 为本地栈上完整初始化的结构体，
        // 长度按 size_of 传入；每个返回值都在使用前检查。
        unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle == 0 {
                return None;
            }
            let job = Job(handle);
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if restricted {
                info.BasicLimitInformation.LimitFlags |=
                    JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_JOB_MEMORY;
                info.BasicLimitInformation.ActiveProcessLimit = 32;
                info.JobMemoryLimit = 512 * 1024 * 1024;
            }
            let configured = SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                std::ptr::addr_of!(info).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if configured == 0 {
                return None;
            }
            if AssignProcessToJobObject(handle, process) == 0 {
                return None;
            }
            Some(job)
        }
    }
}

/// `run_terminal` 起的子进程：普通 spawn，或 Windows 的 Low Integrity 受限子进程。
///
/// 两条路径只在 Windows 上并存（Unix 无 `Confined`）。统一成四个方法后，
/// 下游的流式读取、超时、中断、转后台逻辑完全不必分叉。
enum ShellChild {
    Plain(tokio::process::Child),
    #[cfg(windows)]
    Confined(crate::sandbox::windows_confined::ConfinedChild),
}

impl ShellChild {
    fn take_stdout(&mut self) -> Option<Box<dyn tokio::io::AsyncRead + Unpin + Send>> {
        match self {
            Self::Plain(child) => child.stdout.take().map(boxed_read),
            #[cfg(windows)]
            Self::Confined(child) => child
                .stdout
                .take()
                .map(|f| boxed_read(tokio::fs::File::from_std(f))),
        }
    }

    fn take_stderr(&mut self) -> Option<Box<dyn tokio::io::AsyncRead + Unpin + Send>> {
        match self {
            Self::Plain(child) => child.stderr.take().map(boxed_read),
            #[cfg(windows)]
            Self::Confined(child) => child
                .stderr
                .take()
                .map(|f| boxed_read(tokio::fs::File::from_std(f))),
        }
    }

    async fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        match self {
            Self::Plain(child) => child.wait().await,
            #[cfg(windows)]
            Self::Confined(child) => child.wait().await,
        }
    }

    async fn kill(&mut self) -> std::io::Result<()> {
        match self {
            Self::Plain(child) => child.kill().await,
            #[cfg(windows)]
            Self::Confined(child) => child.kill().await,
        }
    }

    #[cfg(windows)]
    fn raw_handle(&self) -> Option<std::os::windows::io::RawHandle> {
        match self {
            Self::Plain(child) => child.raw_handle(),
            Self::Confined(child) => Some(child.raw_handle()),
        }
    }
}

fn boxed_read<R>(reader: R) -> Box<dyn tokio::io::AsyncRead + Unpin + Send>
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    Box::new(reader)
}

/// 受限路径的命令行：`CreateProcessAsUserW` 只吃一段字符串，没有 argv 数组。
///
/// PowerShell 走 `-EncodedCommand`（脚本按 UTF-16LE + base64 传入）：命令行引号规则
/// 不参与解析，脚本里有多少引号都不需转义。cmd 保持与 `raw_arg` 一致的 `/D /S /C "…"`。
#[cfg(windows)]
fn confined_program_args(command: &str, shell: WindowsShell) -> (std::path::PathBuf, String) {
    use base64::Engine as _;
    match shell {
        WindowsShell::PowerShell => {
            let script = powershell_script(command);
            let mut utf16 = Vec::with_capacity(script.len() * 2);
            for unit in script.encode_utf16() {
                utf16.extend_from_slice(&unit.to_le_bytes());
            }
            let encoded = base64::engine::general_purpose::STANDARD.encode(&utf16);
            (
                system_executable(r"System32\WindowsPowerShell\v1.0\powershell.exe"),
                format!(
                    "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {encoded}"
                ),
            )
        }
        WindowsShell::Cmd => (
            system_executable(r"System32\cmd.exe"),
            format!("/D /S /C \"{command}\""),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workspace() -> (tempfile::TempDir, std::path::PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let ws = laji_core::validate_workspace_root(&tmp.path().to_string_lossy()).unwrap();
        (tmp, ws)
    }

    #[test]
    fn decode_terminal_bytes_utf8() {
        assert_eq!(decode_terminal_bytes(b"exit_code=0\n"), "exit_code=0\n");
        assert_eq!(
            decode_terminal_bytes(b"\xEF\xBB\xBFok"),
            "ok",
            "strip UTF-8 BOM",
        );
    }

    #[test]
    #[cfg(windows)]
    fn decode_terminal_bytes_gbk() {
        let (gbk, _, _) = encoding_rs::GB18030.encode("以太网适配器 WLAN");
        let decoded = decode_terminal_bytes(gbk.as_ref());
        assert!(decoded.contains("以太网"), "{decoded}");
        assert!(decoded.contains("WLAN"), "{decoded}");
    }

    #[tokio::test]
    async fn echo_and_exit_code_round_trip() {
        let (_tmp, ws) = workspace();
        let tool = RunTerminalTool::default();
        let out = tool
            .invoke(r#"{"command":"echo hello"}"#, &ws)
            .await
            .unwrap();
        assert!(out.ok, "{}", out.output);
        assert!(out.output.contains("exit_code=0"));
        assert!(out.output.contains("hello"));

        let out = tool.invoke(r#"{"command":"exit 3"}"#, &ws).await.unwrap();
        assert!(!out.ok);
        assert!(out.output.contains("exit_code=3"), "{}", out.output);
    }

    #[tokio::test]
    async fn injected_env_and_cwd_boundary() {
        let (_tmp, ws) = workspace();
        let tool = RunTerminalTool::default();
        let cmd = if cfg!(windows) {
            r#"{"command":"echo $env:NERVE_AGENT"}"#
        } else {
            r#"{"command":"echo $NERVE_AGENT"}"#
        };
        let out = tool.invoke(cmd, &ws).await.unwrap();
        assert!(out.output.contains('1'), "{}", out.output);

        let escape = tool
            .invoke(r#"{"command":"echo x","cwd":"../.."}"#, &ws)
            .await;
        assert!(matches!(escape, Err(laji_core::AgentError::PathEscape(_))));
    }

    #[tokio::test]
    async fn timeout_kills_process() {
        let (_tmp, ws) = workspace();
        let tool = RunTerminalTool::default();
        let cmd = if cfg!(windows) {
            r#"{"command":"Start-Sleep -Seconds 30","timeout_ms":1000}"#
        } else {
            r#"{"command":"sleep 30","timeout_ms":1000}"#
        };
        let started = std::time::Instant::now();
        let out = tool.invoke(cmd, &ws).await.unwrap();
        assert!(!out.ok);
        assert!(out.output.contains("timed out"), "{}", out.output);
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    /// 超时终止必须级联到 shell 拉起的子进程（Job Object）。
    /// 子进程把自己的 pid 写进临时文件，超时后用 tasklist 断言它已不存在。
    #[cfg(windows)]
    #[tokio::test]
    async fn timeout_kills_the_process_tree() {
        let (_tmp, ws) = workspace();
        let pid_file = _tmp.path().join("child.pid");
        let pid_path = pid_file.to_string_lossy().replace('\\', "\\\\");
        let script = format!(
            "$p = Start-Process powershell -ArgumentList '-NoProfile','-Command','Start-Sleep -Seconds 120' -PassThru; \
             Set-Content -Path '{pid_path}' -Value $p.Id; Start-Sleep -Seconds 120"
        );
        // 注意：预算不能贴着 PS 冷启动（并行测试负载下可 >3s，Set-Content 还没执行就被杀，
        // pid 文件缺失造成假失败）。级联杀进程的断言只依赖「超时发生」，预算大小无关。
        let args = serde_json::json!({ "command": script, "timeout_ms": 10_000 }).to_string();

        let out = RunTerminalTool::default().invoke(&args, &ws).await.unwrap();
        assert!(!out.ok);
        assert!(out.output.contains("timed out"), "{}", out.output);

        let pid = std::fs::read_to_string(&pid_file)
            .expect("child pid file")
            .trim()
            .to_string();
        assert!(!pid.is_empty(), "child did not report its pid");
        // The job is closed when `invoke` returns; give Windows a moment to reap the tree.
        tokio::time::sleep(Duration::from_millis(500)).await;
        let listed = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .output()
            .expect("tasklist");
        let listed = String::from_utf8_lossy(&listed.stdout);
        assert!(
            !listed.contains(&pid),
            "grandchild {pid} survived the timeout: {listed}"
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn cmd_shell_reports_exit_code() {
        let (_tmp, ws) = workspace();
        let tool = RunTerminalTool::new(WindowsShell::Cmd);
        let out = tool
            .invoke(r#"{"command":"echo from-cmd && exit /b 4"}"#, &ws)
            .await
            .unwrap();
        assert!(!out.ok);
        assert!(out.output.contains("exit_code=4"), "{}", out.output);
        assert!(out.output.contains("from-cmd"), "{}", out.output);
    }

    #[test]
    fn description_names_platform_shell() {
        let d = RunTerminalTool::default().definition();
        if cfg!(windows) {
            assert!(d.description.contains("PowerShell"));
            assert!(RunTerminalTool::new(WindowsShell::Cmd)
                .definition()
                .description
                .contains("cmd"));
        } else {
            assert!(d.description.contains("sh -lc"));
        }
    }

    struct NoStore;
    impl laji_core::CheckpointStore for NoStore {
        fn begin(&self, _: &str, _: &Path, _: &str) -> AgentResult<String> {
            unreachable!()
        }
        fn snapshot(&self, _: &str, _: &str, _: Option<&[u8]>) -> AgentResult<()> {
            unreachable!()
        }
        fn get(&self, _: &str) -> AgentResult<laji_core::CheckpointInfo> {
            unreachable!()
        }
        fn list(&self, _: &str) -> AgentResult<Vec<laji_core::CheckpointInfo>> {
            unreachable!()
        }
        fn entries(&self, _: &str) -> AgentResult<Vec<laji_core::SnapshotEntry>> {
            unreachable!()
        }
    }

    /// 构造一个带工具级中断通道、且 active call 为 `call_id` 的 Run 上下文。
    fn interruptible_ctx(
        call_id: &str,
    ) -> (
        laji_core::RunContext,
        tokio::sync::watch::Sender<Option<laji_core::ToolInterrupt>>,
    ) {
        let (tx, rx) = tokio::sync::watch::channel(None);
        let ctx = laji_core::RunContext::new("r".into(), "cp".into(), Arc::new(NoStore))
            .with_tool_interrupt(rx);
        ctx.set_active_tool_call(Some(call_id));
        (ctx, tx)
    }

    #[tokio::test]
    async fn tool_interrupt_kill_stops_the_command() {
        let (_tmp, ws) = workspace();
        let tool = RunTerminalTool::default();
        let cmd = if cfg!(windows) {
            r#"{"command":"Start-Sleep -Seconds 30","timeout_ms":30000}"#
        } else {
            r#"{"command":"sleep 30","timeout_ms":30000}"#
        };
        let (ctx, tx) = interruptible_ctx("call-1");

        let started = std::time::Instant::now();
        let out = laji_core::CURRENT_RUN
            .scope(ctx, async move {
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    let _ = tx.send(Some(laji_core::ToolInterrupt {
                        call_id: "call-1".into(),
                        kind: ToolInterruptKind::Kill,
                    }));
                });
                tool.invoke(cmd, &ws).await
            })
            .await
            .unwrap();

        // 停止是用户意图而非失败：ok 为真，Run 才会继续下一步。
        assert!(out.ok, "{}", out.output);
        assert!(out.output.contains("stopped by user"), "{}", out.output);
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[tokio::test]
    async fn tool_interrupt_ignores_other_call_ids() {
        let (_tmp, ws) = workspace();
        let tool = RunTerminalTool::default();
        let cmd = if cfg!(windows) {
            r#"{"command":"Start-Sleep -Seconds 1","timeout_ms":30000}"#
        } else {
            r#"{"command":"sleep 1","timeout_ms":30000}"#
        };
        let (ctx, tx) = interruptible_ctx("mine");

        let out = laji_core::CURRENT_RUN
            .scope(ctx, async move {
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    let _ = tx.send(Some(laji_core::ToolInterrupt {
                        call_id: "someone-else".into(),
                        kind: ToolInterruptKind::Kill,
                    }));
                });
                tool.invoke(cmd, &ws).await
            })
            .await
            .unwrap();

        // 别人的中断不能结束本次调用：命令应正常跑完。
        assert!(out.ok, "{}", out.output);
        assert!(out.output.contains("exit_code=0"), "{}", out.output);
        assert!(!out.output.contains("stopped by user"), "{}", out.output);
    }

    /// 回归：直接子进程退出后，持管道写端的游离孙进程不能把工具挂死。
    /// 修复前：孙进程继承管道写端 → pipe task 永远等不到 EOF → 工具挂到外层
    /// TOOL_INVOKE_TIMEOUT 强杀，期间 CancelTool 全部失效（按钮"没用"）。
    #[tokio::test]
    async fn exited_shell_does_not_hang_on_grandchild_holding_pipes() {
        let (_tmp, ws) = workspace();
        let tool = RunTerminalTool::default();
        // 孙进程存活 30s 且持有继承来的管道写端；主脚本 1s 后退出。
        // 宽限期 5s：工具应在 ~6s 内返回，而不是等孙进程退出（30s+）。
        let cmd = if cfg!(windows) {
            r#"{"command":"Start-Process powershell -WindowStyle Hidden -ArgumentList '-Command','Start-Sleep -Seconds 30'; Start-Sleep -Seconds 1; 'done'","timeout_ms":60000}"#
        } else {
            r#"{"command":"nohup sh -c 'sleep 30' >/dev/null 2>&1 & sleep 1; echo done","timeout_ms":60000}"#
        };

        let started = std::time::Instant::now();
        let out = tool.invoke(cmd, &ws).await.unwrap();

        assert!(out.ok, "{}", out.output);
        assert!(out.output.contains("exit_code=0"), "{}", out.output);
        assert!(out.output.contains("done"), "{}", out.output);
        // 挂死时该断言会等到孙进程退出（30s+）甚至外层强杀才可能通过。
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "tool hung on grandchild-held pipes: {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn streams_output_deltas_from_the_pipe_task() {
        let (_tmp, ws) = workspace();
        let tool = RunTerminalTool::default();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let ctx = laji_core::RunContext::new("r".into(), "cp".into(), Arc::new(NoStore))
            .with_side_events(tx);
        ctx.set_active_tool_call(Some("call-1"));

        let out = laji_core::CURRENT_RUN
            .scope(ctx, async move {
                tool.invoke(r#"{"command":"echo probe-line"}"#, &ws).await
            })
            .await
            .unwrap();
        assert!(out.ok, "{}", out.output);

        // 增量在 tokio::spawn 出来的 pipe task 里产生，而 task-local 不跨 spawn 继承：
        // 回归保护，防止再退回到 current_run() 而让实时输出静默消失。
        let mut streamed = String::new();
        while let Ok(ev) = rx.try_recv() {
            if let laji_core::RunSideEvent::ToolOutputDelta {
                call_id,
                text_delta,
            } = ev
            {
                assert_eq!(call_id, "call-1");
                streamed.push_str(&text_delta);
            }
        }
        assert!(
            streamed.contains("probe-line"),
            "no output delta reached the run: {streamed:?}"
        );
    }

    #[cfg(not(windows))]
    #[tokio::test]
    async fn tool_interrupt_background_keeps_the_process_alive() {
        let (_tmp, ws) = workspace();
        let tool = RunTerminalTool::default();
        let marker = ws.join("bg.log");
        // 每 100ms 追加一行，用行数增长证明进程在工具返回后仍然存活。
        let cmd = format!(
            r#"{{"command":"for i in $(seq 1 60); do echo tick | tee -a {} ; sleep 0.1; done","timeout_ms":30000}}"#,
            marker.display()
        );
        let (ctx, tx) = interruptible_ctx("bg");

        let out = laji_core::CURRENT_RUN
            .scope(ctx, async move {
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    let _ = tx.send(Some(laji_core::ToolInterrupt {
                        call_id: "bg".into(),
                        kind: ToolInterruptKind::Background,
                    }));
                });
                tool.invoke(&cmd, &ws).await
            })
            .await
            .unwrap();

        assert!(out.ok, "{}", out.output);
        assert!(out.output.contains("moved to background"), "{}", out.output);

        // 轮询而非固定等待：进程可能在中断时还没写出第一行，关键是它在工具返回**之后**
        // 仍在推进（否则 kill_on_drop / Job 已经把它带走了）。
        let lines = |p: &std::path::Path| {
            std::fs::read_to_string(p)
                .map(|s| s.lines().count())
                .unwrap_or(0)
        };
        let at_return = lines(&marker);
        let mut grew = false;
        for _ in 0..50 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if lines(&marker) > at_return.max(1) {
                grew = true;
                break;
            }
        }
        assert!(
            grew,
            "backgrounded process stopped writing (was {at_return} lines at return)"
        );
    }

    #[cfg(not(windows))]
    #[tokio::test]
    async fn bwrap_sandbox_fail_closed_without_binary() {
        if bwrap_available() {
            eprintln!("skip: bwrap is installed");
            return;
        }
        let (_tmp, ws) = workspace();
        let tool = RunTerminalTool::default();
        let ctx = laji_core::RunContext::new("r".into(), "cp".into(), Arc::new(NoStore))
            .with_sandbox_bwrap(true);
        let out = laji_core::CURRENT_RUN
            .scope(ctx, async move {
                tool.invoke(r#"{"command":"echo x"}"#, &ws).await
            })
            .await
            .unwrap();
        assert!(!out.ok);
        assert!(out.output.contains("bwrap"));
    }

    #[cfg(not(windows))]
    #[tokio::test]
    async fn bwrap_sandbox_runs_when_available() {
        if !bwrap_available() {
            eprintln!("skip: bwrap not installed");
            return;
        }
        let (_tmp, ws) = workspace();
        let tool = RunTerminalTool::default();
        let ctx = laji_core::RunContext::new("r".into(), "cp".into(), Arc::new(NoStore))
            .with_sandbox_bwrap(true);
        let out = laji_core::CURRENT_RUN
            .scope(ctx, async move {
                tool.invoke(r#"{"command":"echo sandbox-ok"}"#, &ws).await
            })
            .await
            .unwrap();
        assert!(out.ok, "{}", out.output);
        assert!(out.output.contains("sandbox-ok"), "{}", out.output);
    }

    /// 场景：默认档（Seatbelt）下，工作区内写入正常落地。
    /// 嵌套沙箱里 `sandbox-exec` 本身跑不起来（exit 71），此时跳过——不是行为失败。
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn seatbelt_sandbox_allows_workspace_write() {
        use crate::sandbox::SandboxAdapter;
        if !crate::sandbox::macos_seatbelt::MacosSeatbeltAdapter.available(None) {
            eprintln!("skip: sandbox-exec unusable (nested sandbox?)");
            return;
        }
        let (_tmp, ws) = workspace();
        let profile = crate::sandbox::macos_seatbelt::profile(&ws, &[]);
        let tool = RunTerminalTool::default();
        let ctx = laji_core::RunContext::new("r".into(), "cp".into(), Arc::new(NoStore))
            .with_sandbox_seatbelt(Some(profile));
        let ws_for_run = ws.clone();
        let out = laji_core::CURRENT_RUN
            .scope(ctx, async move {
                tool.invoke(r#"{"command":"touch ./inside.txt"}"#, &ws_for_run)
                    .await
            })
            .await
            .unwrap();
        assert!(out.ok, "{}", out.output);
        assert!(ws.join("inside.txt").exists(), "工作区内写入应落地");
    }

    /// 场景：默认档下往家目录写，被 Seatbelt 以 `Operation not permitted` 拒掉。
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn seatbelt_sandbox_denies_write_outside_workspace() {
        use crate::sandbox::SandboxAdapter;
        if !crate::sandbox::macos_seatbelt::MacosSeatbeltAdapter.available(None) {
            eprintln!("skip: sandbox-exec unusable (nested sandbox?)");
            return;
        }
        let (_tmp, ws) = workspace();
        let profile = crate::sandbox::macos_seatbelt::profile(&ws, &[]);
        let tool = RunTerminalTool::default();
        let ctx = laji_core::RunContext::new("r".into(), "cp".into(), Arc::new(NoStore))
            .with_sandbox_seatbelt(Some(profile));
        let ws_for_run = ws.clone();
        let out = laji_core::CURRENT_RUN
            .scope(ctx, async move {
                tool.invoke(
                    r#"{"command":"echo x > ~/laji-sandbox-probe.txt"}"#,
                    &ws_for_run,
                )
                .await
            })
            .await
            .unwrap();
        assert!(!out.ok, "越界写必须失败，实际：{}", out.output);
        assert!(
            out.output.contains("not permitted") || out.output.contains("Permission denied"),
            "应看到内核拒绝，实际：{}",
            out.output
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn seatbelt_shell_command_invokes_sandbox_exec_with_profile() {
        let profile = "(version 1)(deny default)";
        let cmd = shell_command(
            "echo hi",
            WindowsShell::PowerShell,
            Path::new("/tmp/ws"),
            false,
            false,
            None,
            Some(profile),
            &[],
        );
        let std_cmd = cmd.as_std();
        assert_eq!(std_cmd.get_program(), "/usr/bin/sandbox-exec");
        let args: Vec<&std::ffi::OsStr> = std_cmd.get_args().collect();
        assert_eq!(args[0], "-p");
        assert_eq!(args[1], profile);
        assert_eq!(args[2], "sh");
        assert_eq!(args[3], "-lc");
    }
}
