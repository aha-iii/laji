//! stdio 传输：拉起 MCP server 子进程，stdin/stdout 承载 JSON-RPC，stderr 转为 tracing 日志。
//!
//! 子进程随 [`StdioServer`] drop 一起被杀（`kill_on_drop`），daemon 退出不会留下孤儿进程。
//! 工作目录是 daemon 自身的 cwd 而不是某个 workspace：MCP server 是全局配置，
//! 一个 daemon 服务多个 workspace，不能把它绑定到其中任意一个。

use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use laji_core::McpServerConfig;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tracing::{debug, warn};

use crate::client::{McpClient, McpError};
use crate::transport::StreamTransport;

/// `CREATE_NO_WINDOW`：新建进程时不弹出控制台窗口（见 `StdioServer::spawn`）。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub struct StdioServer {
    /// `Arc`：同一 server 的所有 `McpTool` 共享一条会话。
    pub client: Arc<McpClient>,
    // 只为持有生命周期；`kill_on_drop` 在 drop 时结束子进程。
    _child: Child,
}

impl StdioServer {
    /// 启动进程并完成握手；握手超时用 `cfg.timeout()`，与 tools/call 共用一个上限。
    pub async fn spawn(cfg: &McpServerConfig) -> Result<Self, McpError> {
        let argv = spawn_argv(cfg);
        let mut cmd = Command::new(&argv[0]);
        cmd.args(&argv[1..])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for (k, v) in &cfg.env {
            cmd.env(k, expand_env(v));
        }

        // daemon 是 GUI 进程（本身没有控制台），spawn 控制台程序时 Windows 会新建一个
        // 控制台窗口；关掉窗口等于杀掉 server（日志里的 `connection closed`）。
        // `CREATE_NO_WINDOW` 让窗口不出现，不影响 stdin/stdout 管道。
        #[cfg(windows)]
        {
            // SAFETY: 只设置 `CREATE_NO_WINDOW`，不改变句柄继承与进程组语义。
            unsafe { cmd.creation_flags(CREATE_NO_WINDOW) };
        }

        let mut child = cmd.spawn().map_err(|e| {
            McpError::Transport(format!("spawn {:?} {:?}: {e}", cfg.command, cfg.args))
        })?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| McpError::Transport("child stdin not captured".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| McpError::Transport("child stdout not captured".into()))?;
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(forward_stderr(cfg.name.clone(), stderr));
        }

        let (transport, incoming) = StreamTransport::new(&cfg.name, stdout, stdin);
        let client =
            McpClient::connect_with(cfg.name.clone(), transport, incoming, cfg.timeout()).await?;
        Ok(Self {
            client: Arc::new(client),
            _child: child,
        })
    }

    /// 拆成会话与子进程句柄（hub 统一持有）。
    pub fn into_parts(self) -> (Arc<McpClient>, Child) {
        (self.client, self._child)
    }
}

/// 把 server 的 stderr 逐行转成 debug 日志；server 崩溃时 warn 一次。
async fn forward_stderr(name: String, stderr: tokio::process::ChildStderr) {
    let mut lines = BufReader::new(stderr).lines();
    loop {
        match lines.next_line().await {
            Ok(Some(line)) => debug!(server = %name, "{line}"),
            Ok(None) => break,
            Err(e) => {
                warn!(server = %name, error = %e, "stderr read failed");
                break;
            }
        }
    }
}

/// 展开 `${VAR}`；未定义的变量保留原文，便于用户从日志里发现拼写错误。
/// 不支持 `$VAR` 裸形式，避免把含 `$` 的普通值误改。
pub fn expand_env(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(start) = rest.find("${") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        match after.find('}') {
            Some(end) => {
                let var = &after[..end];
                match std::env::var(var) {
                    Ok(v) => out.push_str(&v),
                    Err(_) => out.push_str(&rest[start..start + 2 + end + 1]),
                }
                rest = &after[end + 1..];
            }
            None => {
                out.push_str(&rest[start..]);
                rest = "";
            }
        }
    }
    out.push_str(rest);
    out
}

/// 最终交给 [`Command`] 的 argv（program 在首位）。
///
/// Windows 的进程创建只补 `.exe`，不解析 `.cmd`/`.bat`，而 npm 生态的
/// `npx`/`npm`/`pnpm` 都只有批处理包装器，于是直接 spawn 就是 `program not found`。
/// 命中包装器时改走 `cmd.exe /d /s /c`，与其它 MCP 客户端的行为一致。
fn spawn_argv(cfg: &McpServerConfig) -> Vec<String> {
    #[cfg(windows)]
    {
        if let Some(argv) = windows_shell_wrap(&cfg.command, &cfg.args) {
            return argv;
        }
    }

    let mut argv = Vec::with_capacity(cfg.args.len() + 1);
    argv.push(cfg.command.clone());
    argv.extend(cfg.args.iter().cloned());
    argv
}

/// 命中 `.cmd`/`.bat` 时返回 `cmd.exe /d /s /c "<命令行>"`；否则 `None`，
/// 让可执行文件和「命令根本不存在」两种情况都保持原生报错。
///
/// 限制：包装后子进程是 `cmd.exe`，`kill_on_drop` 只能结束它，server 进程可能短暂残留。
#[cfg(windows)]
fn windows_shell_wrap(command: &str, args: &[String]) -> Option<Vec<String>> {
    let script = resolve_batch_script(command)?;
    let mut line = quote_cmd_arg(&script.to_string_lossy());
    for arg in args {
        line.push(' ');
        line.push_str(&quote_cmd_arg(arg));
    }
    let comspec = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_string());
    Some(vec![comspec, "/d".into(), "/s".into(), "/c".into(), line])
}

/// 解析出 `.cmd`/`.bat` 的完整路径；同目录同名 `.exe`/`.com` 优先（与默认 `PATHEXT` 同序）时返回 `None`。
#[cfg(windows)]
fn resolve_batch_script(command: &str) -> Option<std::path::PathBuf> {
    use std::path::{Path, PathBuf};

    const SCRIPT_EXTS: [&str; 2] = [".cmd", ".bat"];
    const SCRIPT_NAMES: [&str; 2] = ["cmd", "bat"];
    const EXE_EXTS: [&str; 2] = [".exe", ".com"];

    let named = Path::new(command);
    if let Some(ext) = named.extension() {
        let ext = ext.to_string_lossy().to_ascii_lowercase();
        return (SCRIPT_NAMES.contains(&ext.as_str()) && named.is_file())
            .then(|| named.to_path_buf());
    }

    let mut dirs: Vec<PathBuf> = Vec::new();
    match named.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dirs.push(dir.to_path_buf()),
        _ => {
            if let Some(path_var) = std::env::var_os("PATH") {
                dirs.extend(std::env::split_paths(&path_var));
            }
        }
    }

    for dir in dirs {
        let base = dir.join(command);
        if EXE_EXTS.iter().any(|ext| append_ext(&base, ext).is_file()) {
            return None;
        }
        for ext in SCRIPT_EXTS {
            let candidate = append_ext(&base, ext);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(windows)]
fn append_ext(path: &std::path::Path, ext: &str) -> std::path::PathBuf {
    let mut raw = path.as_os_str().to_os_string();
    raw.push(ext);
    std::path::PathBuf::from(raw)
}

/// 按 `cmd.exe` 的规则转义单个参数：不含空格与元字符时原样，否则双引号包裹、内部 `"` 写作 `\"`。
/// 已知限制：`cmd` 仍会展开成对的 `%VAR%`。
#[cfg(windows)]
fn quote_cmd_arg(arg: &str) -> String {
    const SPECIAL: [char; 12] = [' ', '\t', '"', '&', '|', '<', '>', '^', '(', ')', '%', '!'];
    if !arg.is_empty() && !arg.chars().any(|c| SPECIAL.contains(&c)) {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    for c in arg.chars() {
        if c == '"' {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('"');
    out
}

/// 便于调用方对握手设置独立超时（例如 npx 首次下载包可能很慢）。
pub async fn spawn_with_timeout(
    cfg: &McpServerConfig,
    startup: Duration,
) -> Result<StdioServer, McpError> {
    tokio::time::timeout(startup, StdioServer::spawn(cfg))
        .await
        .map_err(|_| McpError::Timeout(startup))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expand_env_replaces_known_and_keeps_unknown() {
        std::env::set_var("NERVE_MCP_TEST_VAR", "hello");
        assert_eq!(expand_env("a-${NERVE_MCP_TEST_VAR}-b"), "a-hello-b");
        assert_eq!(
            expand_env("${NERVE_MCP_UNSET_XYZ}"),
            "${NERVE_MCP_UNSET_XYZ}"
        );
        assert_eq!(expand_env("no vars $HOME"), "no vars $HOME");
        assert_eq!(expand_env("unclosed ${X"), "unclosed ${X");
    }

    #[cfg(windows)]
    #[test]
    fn quote_cmd_arg_only_when_needed() {
        assert_eq!(quote_cmd_arg("-y"), "-y");
        assert_eq!(quote_cmd_arg("a b"), "\"a b\"");
        assert_eq!(quote_cmd_arg("a&b"), "\"a&b\"");
        assert_eq!(quote_cmd_arg(""), "\"\"");
    }

    #[cfg(windows)]
    #[test]
    fn windows_wrap_uses_cmd_for_batch_shim() {
        let dir = std::env::temp_dir().join(format!("laji-mcp-wrap-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shim = dir.join("laji-fake-shim.cmd");
        std::fs::write(&shim, "@echo off\r\necho shim-ok\r\n").unwrap();

        let argv = windows_shell_wrap(&shim.to_string_lossy(), &[]).expect("batch shim wraps");
        assert!(argv[0].to_ascii_lowercase().ends_with("cmd.exe"));
        assert_eq!(&argv[1..4], &["/d", "/s", "/c"]);

        let out = std::process::Command::new(&argv[0])
            .args(&argv[1..])
            .output()
            .unwrap();
        assert!(String::from_utf8_lossy(&out.stdout).contains("shim-ok"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(windows)]
    #[test]
    fn windows_wrap_leaves_executables_alone() {
        let comspec = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_string());
        assert!(windows_shell_wrap(&comspec, &[]).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn windows_wrap_resolves_npx_from_path() {
        // 依赖本机 PATH 上的 npm：没有就跳过，不做环境假设。
        if resolve_batch_script("npx").is_none() {
            return;
        }
        let argv = windows_shell_wrap("npx", &["--version".to_string()]).unwrap();
        let out = std::process::Command::new(&argv[0])
            .args(&argv[1..])
            .output()
            .expect("cmd.exe starts");
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(
            out.status.success(),
            "stderr: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(
            stdout.trim().starts_with(|c: char| c.is_ascii_digit()),
            "unexpected stdout: {stdout:?}"
        );
    }

    /// 端到端：`command` 指向 `.cmd` 包装器时，`StdioServer::spawn` 要能完成真实握手。
    /// 包装器内部仍是一个真子进程（node 扮 MCP server），因此覆盖 spawn → 握手整条路径；
    /// 不依赖 npm 包与网络，没有 node 的机器直接跳过。
    #[cfg(windows)]
    #[tokio::test]
    async fn spawns_batch_shim_wrapped_server_end_to_end() {
        let node_ok = std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_ok_and(|out| out.status.success());
        if !node_ok {
            return;
        }

        let dir = std::env::temp_dir().join(format!("laji-mcp-e2e-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-mcp.js");
        std::fs::write(&script, FAKE_MCP_JS).unwrap();
        let shim = dir.join("fake-mcp.cmd");
        std::fs::write(
            &shim,
            format!("@echo off\r\nnode \"{}\"\r\n", script.display()),
        )
        .unwrap();

        let cfg: McpServerConfig = serde_json::from_value(serde_json::json!({
            "name": "wrap-probe",
            "command": shim.to_string_lossy(),
            "timeout_ms": 20000
        }))
        .expect("config parses");

        let server = StdioServer::spawn(&cfg)
            .await
            .expect("initialize handshake through cmd.exe");
        drop(server);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 最小 MCP server：有 `id` 的请求一律应答，保证握手不被未知方法卡住。
    #[cfg(windows)]
    const FAKE_MCP_JS: &str = r#"
const readline = require('readline');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  const empty = { tools: [], resources: [], prompts: [] };
  const result = msg.method === 'initialize'
    ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'shim-fake', version: '0.0.1' } }
    : empty;
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
});
"#;
}
