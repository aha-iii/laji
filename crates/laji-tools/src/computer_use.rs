//! `builtin:computer_use`：操作桌面上**别的应用**（不是 Laji 自己）。
//!
//! 和 `app_eval` / `app_input` 的区别：那两个通过宿主桥驱动 Laji 自己的渲染进程，
//! 只能点 Laji 的 DOM；这个走 macOS AX 或 Windows UI Automation，
//! 能读任何应用的控件树、点任何按钮、往任何输入框打字。
//!
//! 三个不显然的设计：
//!
//! 1. **常驻子进程**。每次动作冷启动一个 helper 要 100ms+，而读一次 AX 树本来就
//!    300–900ms；更要紧的是快照和元素句柄在进程退出时全作废。所以 helper 一次起、
//!    一直用，JSONL 一问一答。
//! 2. **编号绑定快照**。`read` 返回 `[3] Button "保存"`，那个 3 只是本次快照里的下标；
//!    write 直接把快照里存的 AXUIElement 拿来用，不重新按名字扫一遍——界面变了就
//!    重新 read，旧编号会明确报 stale，而不是点错行。
//! 3. **文本优先，截图兜底**。控件树 100 行约 2–3k 字符，同一窗口的截图是 1728 token
//!    起步。截图只在 Canvas / 游戏 / 自绘界面里用。
//!
//! helper 源码在 `crates/laji-tools/computer_use/helper.swift`，
//! 用 `scripts/build-computer-use-helper.sh` 编译到 `crates/laji-tools/bin/laji-cu`。

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use async_trait::async_trait;
use laji_core::ports::checkpoint::DesktopActionSink;
use laji_core::{
    resolve_write_path, Tool, ToolDefinition, ToolInvocationResult, ToolKind, ToolMediaOutcome,
    ToolMediaSource,
};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

use crate::{err_output, ok_output, parse_args, truncate_output};

#[cfg(any(windows, test))]
mod windows;

const READ_TIMEOUT_S: u64 = 20;
const WRITE_TIMEOUT_S: u64 = 25;
const SHOT_TIMEOUT_S: u64 = 25;
/// list_apps 的真实返回能到 70 个进程，这里只留用户认得的那些。
const MAX_APPS: usize = 30;

pub struct ComputerUseTool {
    session: Mutex<Option<Session>>,
    helper: Option<PathBuf>,
}

struct Session {
    /// 只用来持有句柄：`kill_on_drop(true)` 靠它保证 Laji 退出时助手一起走。
    #[allow(dead_code)]
    child: Child,
    stdin: ChildStdin,
    stdout: Lines<BufReader<ChildStdout>>,
    seq: u64,
}

#[derive(Deserialize)]
struct Args {
    #[serde(default = "default_op")]
    op: String,
    #[serde(default)]
    app: Option<String>,
    #[serde(default)]
    window: Option<i64>,
    #[serde(default)]
    index: Option<i64>,
    #[serde(default)]
    snapshot: Option<String>,
    #[serde(default)]
    action: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    role: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    key: Option<String>,
    #[serde(default)]
    x: Option<f64>,
    #[serde(default)]
    y: Option<f64>,
    #[serde(default)]
    dy: Option<i64>,
    #[serde(default)]
    dx: Option<i64>,
    #[serde(default)]
    max_chars: Option<i64>,
    #[serde(default)]
    force: Option<bool>,
    #[serde(default)]
    observe: Option<bool>,
    pages: Option<u8>,
    steps: Option<Vec<Value>>,
    condition: Option<String>,
    /// click_at 的走法：auto（默认，先试无光标的无障碍命中）/ ax（只要无光标那条）/ cursor（挪光标真点）。
    #[serde(default)]
    via: Option<String>,
    /// cdp：CSS selector，和 index/name 互斥。
    #[serde(default)]
    selector: Option<String>,
    /// policy set：目标档位 none / notify / allow。
    #[serde(default)]
    level: Option<String>,
    /// run 专用：要自动完成的桌面任务目标。
    #[serde(default)]
    goal: Option<String>,
    /// run 专用：最大视觉轮次（1..=20，默认 12）。
    #[serde(default)]
    max_steps: Option<u32>,
}

fn default_op() -> String {
    "run".to_string()
}

impl Args {
    fn normalize_action(&mut self) {
        // Accept a write action in the op slot, but never override a conflicting action.
        if matches!(self.op.as_str(),
            "page_scan" | "navigate" | "switch_tab" | "focus" | "click_at" | "scroll" |
            "hover" | "click" | "key" | "type" | "set_value" | "doubleclick" | "rightclick")
            && self.action.as_deref().map_or(true, |a| a == self.op)
        {
            self.action = Some(std::mem::replace(&mut self.op, "write".into()));
        }
    }

    fn payload(&self, id: u64) -> Value {
        let mut map = serde_json::Map::new();
        map.insert("id".into(), json!(id));
        map.insert("op".into(), json!(self.op));
        let pairs: [(&str, Option<Value>); 21] = [
            ("app", self.app.clone().map(Value::String)),
            ("window", self.window.map(|v| json!(v))),
            ("index", self.index.map(|v| json!(v))),
            ("snapshot", self.snapshot.clone().map(Value::String)),
            ("action", self.action.clone().map(Value::String)),
            ("name", self.name.clone().map(Value::String)),
            ("role", self.role.clone().map(Value::String)),
            ("text", self.text.clone().map(Value::String)),
            ("key", self.key.clone().map(Value::String)),
            ("x", self.x.map(|v| json!(v))),
            ("y", self.y.map(|v| json!(v))),
            ("dy", self.dy.map(|v| json!(v))),
            ("dx", self.dx.map(|v| json!(v))),
            ("max_chars", self.max_chars.map(|v| json!(v))),
            ("force", self.force.map(|v| json!(v))),
            ("steps", self.steps.clone().map(Value::Array)),
            ("pages", self.pages.map(|v| json!(v))),
            ("observe", self.observe.map(|v| json!(v))),
            ("via", self.via.clone().map(Value::String)),
            ("selector", self.selector.clone().map(Value::String)),
            ("level", self.level.clone().map(Value::String)),
        ];
        for (k, v) in pairs {
            if let Some(v) = v {
                map.insert(k.into(), v);
            }
        }
        Value::Object(map)
    }

    fn timeout(&self) -> u64 {
        match self.op.as_str() {
            "write" | "sequence" => WRITE_TIMEOUT_S,
            "screenshot" => SHOT_TIMEOUT_S,
            "shadow" => WRITE_TIMEOUT_S,
            "cdp" => WRITE_TIMEOUT_S,
            _ => READ_TIMEOUT_S,
        }
    }
}

impl ComputerUseTool {
    pub fn new() -> Self {
        Self {
            session: Mutex::new(None),
            helper: locate_helper(),
        }
    }

    async fn call(&self, args: &Args, screenshot_path: Option<&Path>, mut frames: Option<Frames>) -> Result<Value, String> {
        let helper = self
            .helper
            .as_ref()
            .ok_or_else(|| missing_helper_hint())?;

        let mut guard = self.session.lock().await;

        // 只有无副作用且不依赖旧快照的查询可以重发。连接断开时动作可能已经执行。
        let retryable = matches!(args.op.as_str(), "status" | "list_apps" | "get_app" | "read" | "screenshot");
        for attempt in 0..2 {
            // 请求取消时同时丢弃正在执行的连接，避免下一次读到旧响应。
            let mut sess = match guard.take() {
                Some(session) => session,
                None => spawn(helper)?,
            };
            let mut payload = args.payload(sess.seq + 1);
            // 只信任运行时的标识，停止本轮桌面操作后，模型不能自行换 ID 恢复。
            if let Some(run) = laji_core::current_run() {
                payload["run_id"] = Value::String(run.run_id);
            }
            if let Some(path) = screenshot_path {
                payload["output_path"] = json!(path);
            }
            match roundtrip(&mut sess, &payload, args.timeout(), frames.take()).await {
                Ok(result) => {
                    *guard = Some(sess);
                    return result;
                }
                Err(e) => {
                    if !retryable || attempt != 0 || e.starts_with("E_DRIVER_TIMEOUT") {
                        return Err(e);
                    }
                    tracing::warn!(error = %e, "laji-cu 会话失效，重启后重试一次");
                }
            }
        }
        unreachable!("loop always returns")
    }

    /// 供流式桌面执行引擎（`op="run"`）直接复用的底层调用，省去外层参数渲染与磁盘落盘。
    async fn call_raw(&self, req: &Value) -> Result<Value, String> {
        let helper = self
            .helper
            .as_ref()
            .ok_or_else(|| missing_helper_hint())?;
        let op = req.get("op").and_then(Value::as_str).unwrap_or("");
        let retryable = matches!(op, "status" | "list_apps" | "get_app" | "read" | "frame");
        let timeout_s = match op {
            "write" | "sequence" | "cdp" => WRITE_TIMEOUT_S,
            "frame" | "screenshot" => SHOT_TIMEOUT_S,
            _ => READ_TIMEOUT_S,
        };
        let mut guard = self.session.lock().await;
        if op == "finish" && guard.is_none() {
            return Ok(Value::Null);
        }
        for attempt in 0..2 {
            let mut sess = match guard.take() {
                Some(session) => session,
                None => spawn(helper)?,
            };
            let mut payload = req.clone();
            payload["id"] = json!(sess.seq + 1);
            if let Some(run) = laji_core::current_run() {
                payload["run_id"] = Value::String(run.run_id);
            }
            match roundtrip(&mut sess, &payload, timeout_s, None).await {
                Ok(result) => {
                    *guard = Some(sess);
                    return result;
                }
                Err(e) => {
                    if !retryable || attempt != 0 || e.starts_with("E_DRIVER_TIMEOUT") {
                        return Err(e);
                    }
                    tracing::warn!(error = %e, "laji-cu 流式会话失效，重启后重试一次");
                }
            }
        }
        unreachable!("loop always returns")
    }
}

struct ToolActionSink<'a> {
    tool: &'a ComputerUseTool,
}

#[async_trait]
impl<'a> DesktopActionSink for ToolActionSink<'a> {
    async fn exec(&self, payload: Value) -> Result<Value, String> {
        #[cfg(not(windows))]
        return self.tool.call_raw(&payload).await;
        #[cfg(windows)]
        {
            // One budget across replacement frames. Only incidental mouse motion
            // can clear automatically. A paused write is never replayed.
            let mut deadline = None;
            loop {
                let result = self.tool.call_raw(&payload).await;
                if !matches!(&result, Err(message) if message.contains("E_USER_PAUSED")) {
                    return result;
                }
                let until = *deadline.get_or_insert_with(||
                    tokio::time::Instant::now() + Duration::from_millis(2500));
                loop {
                    let status = self.tool.call_raw(&json!({"op":"status"})).await
                        .map_err(|error| format!("E_INTERRUPTED {error}"))?;
                    if !windows::wait_for_pointer(&status)? {
                        if payload["op"] == "frame" { break; }
                        return Err("E_REOBSERVE 输入已变化，请重新观察窗口，勿重放上一步".into());
                    }
                    if tokio::time::Instant::now() >= until {
                        return Err("E_USER_PAUSED 鼠标仍在移动，已中断队列，等待用户继续。".into());
                    }
                    tokio::time::sleep(Duration::from_millis(125)).await;
                }
            }
        }
    }

    fn progress(&self, detail: String, done: u32, total: u32) {
        if let Some(ctx) = laji_core::current_run() {
            if let (Some(tx), Some(call_id)) = (&ctx.side_events, ctx.current_tool_call_id()) {
                let _ = tx.send(laji_core::RunSideEvent::ToolProgress {
                    call_id,
                    phase: "desktop".into(),
                    detail,
                    done,
                    total,
                });
            }
        }
    }
}

fn spawn(helper: &Path) -> Result<Session, String> {
    let mut command = Command::new(helper);
    #[cfg(windows)]
    windows::configure(&mut command);
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env_remove("VITE_DEV_SERVER_URL")
        .env_remove("ELECTRON_RENDERER_URL")
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("启动 laji-cu 失败（{}）：{e}", helper.display()))?;
    let stdin = child.stdin.take().ok_or("laji-cu 没有 stdin")?;
    let stdout = child.stdout.take().ok_or("laji-cu 没有 stdout")?;
    Ok(Session {
        child,
        stdin,
        stdout: BufReader::new(stdout).lines(),
        seq: 0,
    })
}

// 外层错误表示连接失效，内层错误表示 helper 正常拒绝请求。
type Frames = tokio::sync::watch::Sender<Option<(u64, String)>>;

fn report_step(done: u32, total: u32) {
    if let Some(ctx) = laji_core::current_run() {
        if let (Some(tx), Some(call_id)) = (&ctx.side_events, ctx.current_tool_call_id()) {
            let _ = tx.send(laji_core::RunSideEvent::ToolProgress {
                call_id, phase: "desktop".into(), detail: format!("已完成 {done}/{total} 步"), done, total,
            });
        }
    }
}

async fn roundtrip(
    sess: &mut Session,
    payload: &Value,
    secs: u64,
    frames: Option<Frames>,
) -> Result<Result<Value, String>, String> {
    sess.seq += 1;
    let mut line = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    line.push('\n');

    let io = async {
        #[cfg(windows)]
        if sess.seq == 1 {
            sess.stdin.write_all(windows::source().as_bytes()).await
                .map_err(|e| format!("Windows 桌面驱动初始化失败：{e}"))?;
        }
        sess.stdin.write_all(line.as_bytes()).await.map_err(|e| format!("写请求失败：{e}"))?;
        sess.stdin.flush().await.map_err(|e| format!("写请求失败：{e}"))?;
        let mut events = 0u64;
        loop {
            let text = sess.stdout.next_line().await.map_err(|e| format!("读响应失败：{e}"))?
                .ok_or_else(|| "laji-cu 已退出".to_string())?;
            let mut value: Value = serde_json::from_str(&text).map_err(|e| format!("laji-cu JSON：{e}"))?;
            if value.get("id") != payload.get("id") {
                return Err("laji-cu 响应编号与请求不一致".to_owned());
            }
            if value.get("event").is_none() { return Ok(value); }
            events += 1;
            if events > 8 { return Err("桌面事件超限".into()); }
            match value["event"].as_str() {
                Some("step") if payload["op"] == "sequence" => {
                    let total = payload["steps"].as_array().map_or(0, Vec::len);
                    if value["done"] != events || value["total"] != total as u64 || events > total as u64 {
                        return Err("队列进度异常".into());
                    }
                    report_step(events as u32, total as u32);
                }
                Some("frame") if payload["op"] == "watch" && value["seq"] == events => {
                    let Value::String(jpeg) = value["jpeg"].take() else { return Err("窗口帧缺失".into()) };
                    if jpeg.len() > 700_000 { return Err("窗口帧过大".into()); }
                    if let Some(tx) = &frames { tx.send_replace(Some((events, jpeg))); }
                }
                _ => return Err("未知桌面事件".into()),
            }
        }
    };

    let op = payload["op"].as_str().unwrap_or("unknown");
    #[cfg(windows)]
    let secs = windows::request_budget(op, sess.seq == 1, secs);
    let start = std::time::Instant::now();
    let response = tokio::time::timeout(Duration::from_secs(secs), io).await;
    tracing::info!(op, elapsed_ms = start.elapsed().as_millis() as u64,
        timed_out = response.is_err(), "desktop driver request");
    let value = response.map_err(|_| format!("E_DRIVER_TIMEOUT 桌面驱动 {op} 超过 {secs}s 未响应，已断开。请重新观察，勿重放动作。"))??;

    if value.get("id") != payload.get("id") {
        return Err("laji-cu 响应编号与请求不一致".into());
    }
    if value.get("ok").and_then(Value::as_bool) == Some(false) {
        let msg = value
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("未知错误");
        let detail = match value.get("code").and_then(Value::as_str) {
            Some(code) => format!("{code} · {msg}"),
            None => msg.to_string(),
        };
        return Ok(Err(detail));
    }
    Ok(Ok(value.get("data").cloned().unwrap_or(Value::Null)))
}

#[cfg(windows)]
fn locate_helper() -> Option<PathBuf> {
    windows::locate()
}

#[cfg(windows)]
fn missing_helper_hint() -> String {
    "未找到 Windows PowerShell 5.1，内置 UI Automation 驱动无法启动。".into()
}

#[cfg(not(windows))]
fn locate_helper() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("LAJI_CU_HELPER") {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Some(p);
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("laji-cu"));
            // 打包后 helper 可能和 exe 同级，也可能在 Contents/Resources 下。
            candidates.push(dir.join("../Resources/laji-cu"));
        }
    }
    // 开发态：仓库里的编译产物。
    candidates.push(PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/bin/laji-cu")));
    candidates.into_iter().find(|p| p.is_file())
}

#[cfg(not(windows))]
fn missing_helper_hint() -> String {
    "没有找到 laji-cu（macOS 桌面驱动）。先跑 `bash scripts/build-computer-use-helper.sh`，\
     或用 LAJI_CU_HELPER 指向编译好的二进制。"
        .into()
}

fn is_noise_app(name: &str, bundle: &str) -> bool {
    let n = name.to_lowercase();
    let b = bundle.to_lowercase();
    b.contains(".xpc")
        || b.contains("webkit")
        || b.contains(".helper")
        || n.ends_with("agent")
        || n.ends_with("helper")
        || n.contains("helper (")
        || matches!(
            n.as_str(),
            "loginwindow" | "dock" | "program坞" | "systemuiserver" | "controlcenter"
        )
}

fn render_apps(data: &Value) -> String {
    let empty = Vec::new();
    let apps = data.get("apps").and_then(Value::as_array).unwrap_or(&empty);
    let mut shown = 0usize;
    let mut out = String::new();
    for app in apps {
        if shown >= MAX_APPS {
            break;
        }
        let name = app.get("name").and_then(Value::as_str).unwrap_or("");
        let bundle = app.get("bundle").and_then(Value::as_str).unwrap_or("");
        if name.is_empty() || is_noise_app(name, bundle) {
            continue;
        }
        shown += 1;
        let pid = app.get("pid").and_then(Value::as_i64).unwrap_or(0);
        let front = app.get("active").and_then(Value::as_bool).unwrap_or(false);
        let mark = if front { " ← 前台" } else { "" };
        out.push_str(&format!("{name}  ({bundle}, pid {pid}){mark}\n"));
    }
    let total = apps.len();
    if shown < total {
        out.push_str(&format!(
            "…共 {} 个进程，上面是 {} 个用户应用。可以用 PID 指定 app。\n",
            total, shown
        ));
    }
    out
}

fn render_read(data: &Value) -> String {
    let app = data.get("app").and_then(Value::as_str).unwrap_or("?");
    let title = data.get("window_title").and_then(Value::as_str).unwrap_or("");
    let snap = data.get("snapshot").and_then(Value::as_str).unwrap_or("?");
    let rows = data.get("rows").and_then(Value::as_i64).unwrap_or(0);
    let nodes = data.get("nodes").and_then(Value::as_i64).unwrap_or(0);
    let truncated = data.get("truncated").and_then(Value::as_bool).unwrap_or(false);

    let mut out = format!("# {app} — 「{title}」 · 快照 {snap} · {rows} 行 / {nodes} 节点\n");
    out.push_str(data.get("text").and_then(Value::as_str).unwrap_or(""));
    out.push('\n');
    if let Some(hint) = data.get("hint").and_then(Value::as_str) {
        out.push_str(&format!("提示：{hint}\n"));
    }
    if truncated {
        out.push_str("（编号只在这一份快照里有效；界面变了就重新 read）\n");
    }
    out
}

fn render_write(data: &Value) -> String {
    let action = data.get("action").and_then(Value::as_str).unwrap_or("?");
    let mut parts = vec![format!("{action} 已下发")];
    if let Some(t) = data.get("target").and_then(Value::as_str) {
        parts.push(format!("目标 {t}"));
    }
    if let Some(v) = data.get("via").and_then(Value::as_str) {
        parts.push(format!("方式 {v}"));
    }
    if let Some(k) = data.get("key").and_then(Value::as_str) {
        parts.push(format!("按键 {k}"));
    }
    if let Some(v) = data.get("value_after").and_then(Value::as_str) {
        parts.push(format!("回读「{v}」"));
    }
    if let Some(n) = data.get("note").and_then(Value::as_str) {
        parts.push(n.to_string());
    }
    parts.join(" · ") + "\n"
}

fn render_status(data: &Value) -> String {
    if data["platform"] == "windows" {
        return if data["stopped"] == true {
            "Windows UI Automation 已停止本轮操作，等待用户发出新指令。".into()
        } else if data["temporary"] == true {
            "用户正在移动鼠标，静止 1.5 秒后重新观察窗口。".into()
        } else if data["suspended"] == true {
            "Windows UI Automation 已暂停，等待用户在控制条继续。".into()
        } else {
            "Windows UI Automation 已就绪。后台控件点击和填写可用 via=uia。前台任务在鼠标静止 1.5 秒后重新观察，点击或打字后需手动继续。连按两次 Esc 停止。".into()
        };
    }
    let trusted = data.get("ax_trusted").and_then(Value::as_bool).unwrap_or(false);
    let capture = data.get("screen_capture").and_then(Value::as_bool).unwrap_or(false);
    let mut out = format!(
        "laji-cu {} · 辅助功能 {} · 屏幕录制 {}\n",
        data.get("version").and_then(Value::as_str).unwrap_or("?"),
        if trusted { "已授权" } else { "未授权" },
        if capture { "已授权" } else { "未授权" },
    );
    if !trusted {
        out.push_str(
            "辅助功能没开：系统设置 → 隐私与安全性 → 辅助功能，勾上运行 Laji 的进程（开发态是终端/iTerm，打包后是 Laji）。\n",
        );
    }
    if !capture {
        out.push_str("屏幕录制没开：只有 screenshot 会受影响，控件树照常能用。\n");
    }
    match data.get("desktop_control").and_then(Value::as_str) {
        Some("stopped") => out.push_str("用户已停止本轮桌面操作。请勿重试。\n"),
        Some("paused") => out.push_str("用户已暂停桌面操作，请等待用户点击「继续」。\n"),
        _ if data.get("paused").and_then(Value::as_bool) == Some(true) => {
            out.push_str("用户正在操作电脑，已暂停前台输入。\n");
        }
        _ => {}
    }
    if data.get("input_tap").and_then(Value::as_bool) == Some(false) {
        out.push_str("输入监听没装上（辅助功能未授权时常见）：人接管检测不生效，动作会照发。\n");
    }
    if let Some(front) = data.get("front") {
        out.push_str(&format!(
            "前台：{}（{}）\n",
            front.get("name").and_then(Value::as_str).unwrap_or("?"),
            front.get("bundle").and_then(Value::as_str).unwrap_or("?"),
        ));
    }
    out
}

fn render(op: &str, data: &Value) -> String {
    match op {
        "list_apps" => render_apps(data),
        "get_app" => {
            let name = data.get("name").and_then(Value::as_str).unwrap_or("?");
            let pid = data.get("pid").and_then(Value::as_i64).unwrap_or(0);
            let front = data.get("frontmost").and_then(Value::as_bool).unwrap_or(false);
            let mut out = format!(
                "{name}（pid {pid}）{} · {} 个窗口\n",
                if front { " · 前台" } else { "" },
                data.get("window_count").and_then(Value::as_i64).unwrap_or(0)
            );
            if let Some(ws) = data.get("windows").and_then(Value::as_array) {
                for (i, w) in ws.iter().enumerate() {
                    out.push_str(&format!(
                        "  [{}] 「{}」 {}x{} @{},{}\n",
                        w["handle"].as_u64().unwrap_or(i as u64),
                        w.get("title").and_then(Value::as_str).unwrap_or(""),
                        w.get("w").and_then(Value::as_i64).unwrap_or(0),
                        w.get("h").and_then(Value::as_i64).unwrap_or(0),
                        w.get("x").and_then(Value::as_i64).unwrap_or(0),
                        w.get("y").and_then(Value::as_i64).unwrap_or(0),
                    ));
                }
            }
            out
        }
        "read" => render_read(data),
        "write" | "sequence" => {
            let mut result = render_write(data);
            if let Some(view) = data.get("observation") {
                result.push_str(&render_read(view));
            }
            if let Some(error) = data.get("observation_error").and_then(Value::as_str) {
                result.push_str(&format!("动作已执行，窗口回读失败。{error}\n"));
            }
            result
        }
        "screenshot" => {
            let path = data.get("path").and_then(Value::as_str).unwrap_or("");
            let bytes = data.get("bytes").and_then(Value::as_i64).unwrap_or(0);
            let hint = if crate::tool_media::model_supports_vision() {
                "本次工具结果已附上窗口画面。"
            } else {
                "当前模型无法直接查看图片。"
            };
            let geometry = data["hint"].as_str().unwrap_or("");
            format!("窗口截图 {path}（{} KB）。{hint}{geometry}\n", bytes / 1024)
        }
        "shadow" => render_shadow(data),
        "cdp" => render_cdp(data),
        "status" => render_status(data),
        "open" => {
            let opened = data.get("opened").and_then(Value::as_str).unwrap_or("应用");
            let front = data.get("front_app").and_then(Value::as_str).unwrap_or("");
            if front.is_empty() {
                format!("已启动 {opened}\n")
            } else {
                format!("已启动 {opened}（当前前台：{front}）\n")
            }
        }
        "resume" => "已继续\n".to_string(),
        _ => data.to_string(),
    }
}

fn render_shadow(data: &Value) -> String {
    let active = data.get("shadow").and_then(Value::as_bool).unwrap_or(false);
    let app = data.get("app").and_then(Value::as_str).unwrap_or("");
    let mut out = String::new();
    if active {
        let b = data.get("bounds").and_then(Value::as_array).cloned().unwrap_or_default();
        let w = b.get(2).and_then(Value::as_i64).unwrap_or(0);
        let h = b.get(3).and_then(Value::as_i64).unwrap_or(0);
        out.push_str(&format!(
            "{app} 已搬进影子桌面（{w}×{h} 的虚拟屏，用户看不见）。\n\
             现在可以 read / write 它：点击按 index 或 name 走 AX，打字走后台注入，都不碰用户的鼠标键盘。\n\
             干完记得 shadow action=off app={app} 把它搬回去。\n"
        ));
        if let Some(r) = data.get("restore_to").and_then(Value::as_array) {
            let (x, y) = (
                r.first().and_then(Value::as_i64).unwrap_or(0),
                r.get(1).and_then(Value::as_i64).unwrap_or(0),
            );
            out.push_str(&format!("原位置记在 ({x}, {y})，off 时搬回。\n"));
        }
    } else if data.get("restored_to").is_some() {
        out.push_str(&format!("{app} 已搬回用户屏幕。\n"));
    } else {
        out.push_str("影子桌面不在使用中。\n");
    }
    out
}

fn render_cdp(data: &Value) -> String {
    let app = data.get("app").and_then(Value::as_str).unwrap_or("");
    if data.get("enabled").and_then(Value::as_bool) == Some(false) {
        let hint = data.get("hint").and_then(Value::as_str).unwrap_or("");
        return format!("{app} 没有开调试端口，走不了 DOM。{hint}\n");
    }
    if let Some(text) = data.get("text").and_then(Value::as_str) {
        let rows = data.get("rows").and_then(Value::as_i64).unwrap_or(0);
        return format!(
            "{app} 的 DOM：{rows} 个可操作元素（这个应用的无障碍树可能是空壳，DOM 不是）\n{text}\n\
             点它用 cdp action=click index=N（不碰光标、不需要窗口在最前）。\n"
        );
    }
    if let Some(r) = data.get("result") {
        let sel = data.get("selector").and_then(Value::as_str).unwrap_or("");
        return format!("{app} 已在页面里执行：{r}\n选择器 {sel}\n");
    }
    if let Some(v) = data.get("value") {
        return format!("{app} 的 JS 返回：{v}\n");
    }
    let port = data.get("port").and_then(Value::as_i64).unwrap_or(0);
    let title = data.get("title").and_then(Value::as_str).unwrap_or("");
    let restarted = data.get("restarted").and_then(Value::as_bool).unwrap_or(false);
    if restarted {
        return format!("{app} 已用调试端口重启（端口 {port}），页面「{title}」。现在可以 cdp action=read 了。\n");
    }
    format!("{app} 的调试端口在 {port}，页面「{title}」。\n")
}

#[async_trait]
impl Tool for ComputerUseTool {
    fn name(&self) -> &str {
        crate::registry::COMPUTER_USE_TOOL
    }

    #[cfg(windows)]
    fn definition(&self) -> ToolDefinition {
        windows::definition()
    }

    #[cfg(not(windows))]
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Drive other macOS apps and browsers. Pass `goal` (and optional `app`, e.g. \"Google Chrome\") to run the fast streaming vision executor in ONE call—it automatically opens/focuses the app, captures downscaled frames with UI structure, executes batched actions line-by-line, and stops to ask the user before irreversible actions. To launch any installed app (e.g. T3 Code, Chrome, WeChat) or URL without terminal sandbox errors (-54), use `op=\"open\"` with `app` (or `op=\"run\"`). Only set `op` to `read`/`write`/`screenshot`/`status` for a single explicit low-level check."
                .into(),
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "goal": {
                        "type": "string",
                        "description": "Primary parameter (when op is omitted or \"run\"): clear multi-step desktop/browser objective, e.g. 'Open Gmail in Chrome and draft an email to alice@example.com, stop before sending'."
                    },
                    "app": {
                        "type": "string",
                        "description": "Target app name or bundle id (e.g. 'Google Chrome', 'T3 Code (Beta)', 'Finder'). Required for op=open."
                    },
                    "op": {
                        "type": "string",
                        "enum": ["run", "open", "read", "write", "screenshot", "cdp", "status"],
                        "description": "Defaults to \"run\" (recommended fast streaming executor). Use \"open\" to launch any desktop app or URL cleanly outside the terminal sandbox."
                    },
                    "max_steps": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 20,
                        "description": "run only: maximum visual planning rounds (default 8, max 20)."
                    },
                    "window": {
                        "type": "integer",
                        "description": "Window index from get_app (default 0)"
                    },
                    "index": {
                        "type": "integer",
                        "description": "Control number printed by the latest read, e.g. 7 for `[7] Button \"保存\"`"
                    },
                    "condition": {"type":"string","description":"watch only. One observable visual condition, max 160 characters. Sends changed window samples to the configured vision model, never acts."},
                    "steps": {
                        "type":"array","minItems":1,"maxItems":8,
                        "description":"sequence only, foreground app. Explicit deterministic steps. No submit, send, delete, purchase, publishing or other confirmation actions.",
                        "items":{"type":"object","additionalProperties":false,"required":["action"],"properties":{
                            "action":{"type":"string","enum":["click","type","key","wait_for"]},
                            "name":{"type":"string","description":"Exact unique accessible label for click or wait_for"},
                            "text":{"type":"string","description":"Single line of plain text for type"},
                            "key":{"type":"string","enum":["cmd+f","cmd+a","tab","shift+tab","escape","left","right","up","down","pageup","pagedown","home","end"]}
                        }}
                    },
                    "pages": { "type": "integer", "minimum": 1, "maximum": 4, "description": "page_scan only. Number of Page Down attempts, default 1. Stops early on unchanged content." },
                    "observe": {
                        "type": "boolean",
                        "description": "Write only. Return a fresh control tree and snapshot immediately after a successful action. Set true when the next action depends on the new interface."
                    },
                    "snapshot": {
                        "type": "string",
                        "description": "Snapshot id (s1, s2…) returned by read. Pass it with the target app and control index. If the window or control changed, read again before retrying. Defaults to the newest snapshot for the target app."
                    },
                    "action": {
                        "type": "string",
                        "enum": ["click", "doubleclick", "rightclick", "click_at", "hover", "type", "type_return", "navigate", "switch_tab", "page_scan", "key", "set_value", "scroll", "focus", "on", "off", "off_all", "status", "enable", "read", "eval"],
                        "description": "write: click uses AXPress (no focus steal); click_at needs x/y; type needs text; key needs a chord like cmd+s. shadow: on = move this app's window to the hidden display, off = bring it back, off_all = bring everything back, status = report. cdp: status = is the debug port up, enable = restart the app with a debug port (closes its windows!), read = numbered DOM rows, click/type/key = act on one row, eval = run JS"
                    },
                    "force": { "type": "boolean", "description": "write only. Send anyway while the user is driving (default false: the call fails with user_took_over)" },
                    "via": { "type": "string", "enum": ["auto", "ax", "cursor"], "description": "click_at only. auto (default) tries a cursor-free accessibility press first, then falls back to a real cursor click; ax never moves the cursor (fails if the app exposes no accessibility); cursor always drives the real pointer" },
                    "name": {
                        "type": "string",
                        "description": "Control label to target instead of index (match by substring)"
                    },
                    "selector": {
                        "type": "string",
                        "description": "cdp only: CSS selector, used instead of index/name"
                    },
                    "role": {
                        "type": "string",
                        "description": "Optional role filter for name matching: button, textfield, menuitem…"
                    },
                    "text": {
                        "type": "string",
                        "description": "Text to type or set, or full HTTP(S) URL for navigate / type_return"
                    },
                    "key": {
                        "type": "string",
                        "description": "Key chord: cmd+s, cmd+shift+4, return, tab, escape, arrows, f1–f12"
                    },
                    "x": { "type": "number", "description": "Screen x for click_at" },
                    "y": { "type": "number", "description": "Screen y for click_at" },
                    "dy": { "type": "integer", "description": "Vertical scroll delta in pixels (negative scrolls down)" },
                    "dx": { "type": "integer", "description": "Horizontal scroll delta" },
                    "max_chars": { "type": "integer", "description": "read only: text budget, default 9000" },
                    "level": {
                        "type": "string",
                        "enum": ["none", "notify", "allow"],
                        "description": "policy set only: target disturb level."
                    }
                }
            }),
            kind: ToolKind::Execute,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        workspace: &Path,
    ) -> laji_core::AgentResult<ToolInvocationResult> {
        let Some(ctx) = laji_core::current_run() else {
            return self.invoke_inner(arguments_json, workspace).await;
        };
        tokio::select! {
            biased;
            _ = ctx.wait_tool_interrupt() => Ok(err_output("桌面任务已取消，当前步骤可能部分执行，禁止重放。")),
            result = self.invoke_inner(arguments_json, workspace) => result,
        }
    }
}

impl ComputerUseTool {
    async fn invoke_inner(
        &self,
        arguments_json: &str,
        workspace: &Path,
    ) -> laji_core::AgentResult<ToolInvocationResult> {
        let mut args: Args = parse_args(arguments_json)?;
        args.normalize_action();
        #[cfg(windows)]
        if let Err(reason) = windows::validate(&args) {
            return Ok(err_output(reason));
        }
        if args.steps.is_some() && args.op != "sequence" {
            return Ok(err_output("steps 只能用于 sequence。"));
        }
        // 严格校验 op 与 action 搭配，杜绝 op=status/resume/screenshot 带 action 时静默返回 ok=true 空转。
        if let Some(act) = args.action.as_deref() {
            if !matches!(args.op.as_str(), "write" | "shadow" | "cdp" | "policy") {
                let hint = match act {
                    "click" | "doubleclick" | "rightclick" | "click_at" | "type"
                    | "type_return" | "navigate" | "page_scan" | "key" | "set_value"
                    | "scroll" | "focus" => {
                        format!(
                            "op={} 不接受 action={}；执行界面动作请改用 op=\"write\" action=\"{}\"（或多步任务直接用 op=\"run\"）。",
                            args.op, act, act
                        )
                    }
                    "set" | "enable" => {
                        format!(
                            "op={} 不接受 action={}；调整打扰策略请用 op=\"policy\" action=\"set\"，启用调试端口请用 op=\"cdp\" action=\"enable\"。",
                            args.op, act
                        )
                    }
                    _ => format!("op={} 不接受 action={}，请移除 action 或改用正确的 op。", args.op, act),
                };
                return Ok(err_output(hint));
            }
        }
        if args.op == "run" {
            let goal = args.goal.as_deref().unwrap_or("").trim();
            if goal.is_empty() {
                return Ok(err_output("op=run 需要提供非空的 goal（要完成的桌面任务目标）。"));
            }
            let Some(observer) = laji_core::current_run().and_then(|r| r.desktop_observer) else {
                return Ok(err_output("当前模型未启用视觉能力，无法使用 op=run；请改用 read / write。"));
            };
            let sink = ToolActionSink { tool: self };
            let max_steps = args.max_steps.unwrap_or(8).clamp(1, 20);
            let outcome = observer.run_task(goal, args.app.as_deref(), max_steps, &sink).await;
            #[cfg(any(windows, target_os = "macos"))]
            {
                let confirm = outcome.as_ref().is_ok_and(|text| text.starts_with("等待用户确认"));
                let _ = self.call_raw(&json!({"op":"finish", "confirm":confirm})).await;
            }
            return Ok(match outcome {
                Ok(summary) => ok_output(summary),
                Err(msg) => err_output(msg),
            });
        }
        if args.op == "shadow"
            && !matches!(args.action.as_deref(), Some("off_all") | Some("status") | Some("clear"))
            && args.app.is_none()
        {
            return Ok(err_output("shadow 需要 app（action=on/off 时），或者用 action=off_all / status"));
        }
        if args.op == "write" && args.action.is_none() {
            return Ok(err_output("write 需要 action（click / type / type_return / key / set_value / scroll / focus）"));
        }
        let scan = args.op == "write" && args.action.as_deref() == Some("page_scan");
        if args.pages.is_some_and(|n| !scan || !(1..=4).contains(&n)) {
            return Ok(err_output("pages 仅用于 page_scan，取值 1 到 4"));
        }
        if args.op == "write" && args.action.as_deref() == Some("navigate") {
            args.observe.get_or_insert(true);
            args.max_chars.get_or_insert(2400);
        }
        if scan && !crate::tool_media::model_supports_vision() {
            return Ok(err_output("page_scan 需要视觉模型，未翻页。请使用 read。"));
        }
        let screenshot = if scan || (args.op == "screenshot" && crate::tool_media::model_supports_vision()) {
            let relative = format!(".laji/computer-use/{}.png", uuid::Uuid::new_v4());
            let path = resolve_write_path(workspace, &relative)?;
            Some((relative, path))
        } else {
            None
        };
        if args.op == "watch" {
            let condition = args.condition.as_deref().unwrap_or("").trim();
            if condition.is_empty() || condition.chars().count() > 160 {
                return Ok(err_output("watch 需要 1–160 字的可观察条件。"));
            }
            let Some(observer) = laji_core::current_run().and_then(|r| r.desktop_observer) else {
                return Ok(err_output("未启用视觉模型，未采集画面。可使用 read。"));
            };
            let (tx, rx) = tokio::sync::watch::channel(None);
            let result = tokio::try_join!(
                self.call(&args, None, Some(tx)),
                async { Ok::<_, String>(observer.observe(condition, rx).await) }
            );
            return Ok(match result {
                Ok((data, Ok(result))) => ok_output(format!("观察到 {} 帧，{}。仅供判断，未执行操作。", data["frames"], result)),
                Err(msg) | Ok((_, Err(msg))) => err_output(msg),
            });
        }
        let data = match self.call(&args, screenshot.as_ref().map(|(_, path)| path.as_path()), None).await {
            Ok(d) => d,
            Err(msg) => return Ok(err_output(msg)),
        };
        if let Some((relative, path)) = screenshot {
            if !path.is_file() {
                return Ok(ok_output(format!("{}画面未生成，请重新观察，勿重复已下发的动作。", render(&args.op, &data))));
            }
            crate::tool_media::record_tool_media(ToolMediaOutcome {
                workspace_path: relative,
                mime_type: "image/png".into(),
                source: ToolMediaSource::ComputerUseCapture,
            });
        }
        Ok(ok_output(truncate_output(render(&args.op, &data))))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_scan_shorthand_is_validated_as_write() {
        for raw in [
            json!({"op":"page_scan","app":"chrome","pages":3}),
            json!({"op":"page_scan","action":"page_scan","app":"chrome","pages":3}),
            json!({"op":"write","action":"page_scan","app":"chrome","pages":3}),
        ] {
            let mut args: Args = serde_json::from_value(raw).unwrap();
            args.normalize_action();
            assert!(windows::validate(&args).is_ok());
            assert_eq!(args.op, "write");
            assert_eq!(args.action.as_deref(), Some("page_scan"));
            assert_eq!(args.pages, Some(3));
        }
        let mut bad: Args = serde_json::from_str(r#"{"op":"page_scan","action":"key","app":"chrome"}"#).unwrap();
        bad.normalize_action();
        assert!(windows::validate(&bad).is_err());
    }

    #[test]
    fn chrome_fast_actions_are_exposed_and_keep_page_count() {
        let args: Args = serde_json::from_str(r#"{"op":"write","action":"page_scan","pages":4}"#).unwrap();
        assert_eq!(args.payload(1)["pages"], 4);
        let schema = ComputerUseTool::new().definition().parameters_schema;
        let actions = schema["properties"]["action"]["enum"].as_array().unwrap();
        for name in ["navigate", "page_scan"] {
            assert!(actions.contains(&json!(name)));
        }
        assert!(render_write(&json!({"action":"page_scan","note":"3/4"})).contains("3/4"));
    }

    #[test]
    fn write_observation_is_opt_in_and_keeps_action_result() {
        let args: Args = serde_json::from_str(
            r#"{"op":"write","action":"click","index":1,"observe":true}"#,
        )
        .unwrap();
        assert_eq!(args.payload(1)["observe"], true);

        let output = render("write", &json!({
            "action": "click",
            "observation": {"snapshot": "s2", "text": "[0] Button"},
        }));
        assert!(output.contains("click 已下发"));
        assert!(output.contains("快照 s2"));
        assert!(output.contains("[0] Button"));

        let output = render("write", &json!({
            "action": "click",
            "observation_error": "window closed",
        }));
        assert!(output.contains("click 已下发"));
        assert!(output.contains("window closed"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn driver_rejection_preserves_the_connection() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", r#"
                read -r request
                printf '%s\n' '{"id":1,"ok":false,"code":"stale_control","error":"read again"}'
                read -r request
                printf '%s\n' '{"id":2,"ok":true,"data":{"snapshot":"s2"}}'
            "#])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut session = Session { child, stdin, stdout, seq: 0 };

        let rejected = roundtrip(&mut session, &json!({"id":1}), 2, None).await.unwrap();
        assert!(rejected.unwrap_err().contains("stale_control"));
        let next = roundtrip(&mut session, &json!({"id":2}), 2, None).await.unwrap().unwrap();
        assert_eq!(next["snapshot"], "s2");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn streaming_frames_and_steps_stay_on_their_request() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", r#"
                read -r request
                echo '{"id":1,"event":"frame","seq":1,"jpeg":"first"}'
                echo '{"id":1,"event":"frame","seq":2,"jpeg":"last"}'
                echo '{"id":1,"ok":true,"data":{"frames":2}}'
                read -r request
                echo '{"id":2,"event":"step","done":1,"total":1}'
                echo '{"id":2,"ok":true,"data":{"completed":1}}'
                read -r request
                echo '{"id":3,"event":"step","done":2,"total":2}'
            "#])
            .stdin(Stdio::piped()).stdout(Stdio::piped()).kill_on_drop(true).spawn().unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut session = Session { child, stdin, stdout, seq: 0 };
        let (tx, rx) = tokio::sync::watch::channel(None);
        let data = roundtrip(&mut session, &json!({"id":1,"op":"watch"}),2,Some(tx)).await.unwrap().unwrap();
        assert_eq!(data, json!({"frames":2}));
        assert_eq!(*rx.borrow(), Some((2,"last".into())));
        let next = roundtrip(&mut session, &json!({"id":2,"op":"sequence","steps":[{}]}),2,None).await.unwrap().unwrap();
        assert_eq!(next["completed"],1);
        assert!(roundtrip(&mut session, &json!({"id":3,"op":"sequence","steps":[{},{}]}),2,None).await.is_err());
    }

    #[test]
    fn noise_apps_are_filtered_out() {
        assert!(is_noise_app("BackgroundTaskManagementAgent", "com.apple.backgroundtaskmanagement.agent"));
        assert!(is_noise_app("Doubao Browser Helper", "com.bot.pc.doubao.browser.helper"));
        assert!(is_noise_app("Clash Verge Graphics and Media", "com.apple.WebKit.GPU"));
        assert!(!is_noise_app("Google Chrome", "com.google.Chrome"));
        assert!(!is_noise_app("访达", "com.apple.finder"));
    }

    #[test]
    fn payload_drops_absent_fields() {
        let args: Args = serde_json::from_str(r#"{"op":"read","app":"Finder"}"#).unwrap();
        let p = args.payload(3);
        assert_eq!(p["id"], 3);
        assert_eq!(p["app"], "Finder");
        assert!(p.get("index").is_none());
        assert!(p.get("text").is_none());
    }

    #[cfg(not(windows))]
    #[test]
    fn run_op_is_offered_and_shadow_render_stays_intact() {
        let def = ComputerUseTool::new().definition();
        let ops = &def.parameters_schema["properties"]["op"]["enum"];
        assert!(ops.to_string().contains("\"run\""), "{ops}");
        assert!(def.parameters_schema["properties"].get("goal").is_some());

        let on = render(
            "shadow",
            &json!({"shadow": true, "app": "文本编辑", "bounds": [-1440,0,1440,900],
                    "restore_to": [620,260,603,505]}),
        );
        assert!(on.contains("影子桌面"), "{on}");
        assert!(on.contains("1440×900"), "{on}");
        assert!(on.contains("action=off"), "{on}");

        let off = render("shadow", &json!({"shadow": false, "app": "文本编辑",
                                           "restored_to": [620,260,603,505]}));
        assert!(off.contains("搬回"), "{off}");
    }

    #[tokio::test]
    async fn mismatched_op_and_action_is_rejected_instead_of_silent_ok() {
        let tool = ComputerUseTool::new();
        let res = tool
            .invoke(r#"{"op":"status","action":"click_at","x":100,"y":200}"#, Path::new("."))
            .await
            .unwrap();
        assert!(!res.ok);
        assert!(res.output.contains("op=\"write\""));

        let res2 = tool
            .invoke(r#"{"op":"resume","action":"enable","level":"allow"}"#, Path::new("."))
            .await
            .unwrap();
        assert!(!res2.ok);
        #[cfg(windows)]
        assert!(res2.output.contains("Windows 不支持该操作"));
        #[cfg(not(windows))]
        assert!(res2.output.contains("op=\"policy\""));
    }

    #[cfg(not(windows))]
    #[test]
    fn cdp_rows_and_hint_are_rendered() {
        let rows = render(
            "cdp",
            &json!({"app": "Zaomeng AI", "enabled": true, "port": 62563, "rows": 3,
                    "text": "[0] button \"创作\"\n[1] button \"探索\""}),
        );
        assert!(rows.contains("DOM"), "{rows}");
        assert!(rows.contains("[1] button \"探索\""), "{rows}");
        assert!(rows.contains("index=N"), "{rows}");

        let off = render("cdp", &json!({"app": "Zaomeng AI", "enabled": false,
                                        "hint": "用 cdp action=enable"}));
        assert!(off.contains("enable"), "{off}");

        let def = ComputerUseTool::new().definition();
        assert!(def.parameters_schema["properties"]["op"]["enum"].to_string().contains("cdp"));
        assert!(def.parameters_schema["properties"]["selector"]["type"] == "string");
    }

    #[test]
    fn read_render_keeps_snapshot_and_rows() {
        let data = json!({
            "app": "Chrome", "window_title": "GitHub", "snapshot": "s2",
            "rows": 2, "nodes": 9, "truncated": false,
            "text": "[0] Window \"GitHub\"\n[1] Button \"保存\""
        });
        let out = render("read", &data);
        assert!(out.contains("快照 s2"));
        assert!(out.contains("[1] Button \"保存\""));
    }
}
