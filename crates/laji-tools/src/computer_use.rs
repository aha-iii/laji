//! `builtin:computer_use`：操作这台 Mac 上**别的应用**（不是 Laji 自己）。
//!
//! 和 `app_eval` / `app_input` 的区别：那两个通过宿主桥驱动 Laji 自己的渲染进程，
//! 只能点 Laji 的 DOM；这个走 macOS 无障碍（AXUIElement）和合成输入（CGEvent），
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
use laji_core::{Tool, ToolDefinition, ToolInvocationResult, ToolKind};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

use crate::{err_output, ok_output, parse_args, truncate_output};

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
    /// click_at 的走法：auto（默认，先试无光标的无障碍命中）/ ax（只要无光标那条）/ cursor（挪光标真点）。
    #[serde(default)]
    via: Option<String>,
    /// cdp：CSS selector，和 index/name 互斥。
    #[serde(default)]
    selector: Option<String>,
    /// policy set：目标档位 none / notify / allow。
    #[serde(default)]
    level: Option<String>,
}

impl Args {
    fn payload(&self, id: u64) -> Value {
        let mut map = serde_json::Map::new();
        map.insert("id".into(), json!(id));
        map.insert("op".into(), json!(self.op));
        let pairs: [(&str, Option<Value>); 18] = [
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
            "write" => WRITE_TIMEOUT_S,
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

    async fn call(&self, args: &Args) -> Result<Value, String> {
        let helper = self
            .helper
            .as_ref()
            .ok_or_else(|| missing_helper_hint())?;

        let mut guard = self.session.lock().await;

        // 第一次尝试；助手挂过一次（用户升级了 macOS、被系统回收）就重启一次再试。
        for attempt in 0..2 {
            if guard.is_none() {
                *guard = Some(spawn(helper)?);
            }
            let sess = guard.as_mut().expect("just spawned");
            match roundtrip(sess, &args.payload(sess.seq + 1), args.timeout()).await {
                Ok(v) => return Ok(v),
                Err(e) if attempt == 0 => {
                    tracing::warn!(error = %e, "laji-cu 会话失效，重启后重试一次");
                    *guard = None;
                }
                Err(e) => return Err(e),
            }
        }
        unreachable!("loop always returns")
    }
}

fn spawn(helper: &Path) -> Result<Session, String> {
    let mut child = Command::new(helper)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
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

async fn roundtrip(sess: &mut Session, payload: &Value, secs: u64) -> Result<Value, String> {
    sess.seq += 1;
    let mut line = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    line.push('\n');

    let io = async {
        sess.stdin.write_all(line.as_bytes()).await.map_err(|e| format!("写请求失败：{e}"))?;
        sess.stdin.flush().await.map_err(|e| format!("写请求失败：{e}"))?;
        match sess.stdout.next_line().await {
            Ok(Some(text)) => Ok(text),
            Ok(None) => Err("laji-cu 已退出（stdin 关闭或进程被杀）".to_string()),
            Err(e) => Err(format!("读响应失败：{e}")),
        }
    };

    let text = tokio::time::timeout(Duration::from_secs(secs), io)
        .await
        .map_err(|_| format!("laji-cu 超过 {secs}s 没有回话（AX 可能卡在某个应用上）"))?
        ?;

    let value: Value = serde_json::from_str(&text).map_err(|e| format!("laji-cu 回的不是 JSON：{e}"))?;
    if value.get("ok").and_then(Value::as_bool) == Some(false) {
        let msg = value
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("未知错误");
        return Err(msg.to_string());
    }
    Ok(value.get("data").cloned().unwrap_or(Value::Null))
}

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
            "…共 {} 个进程，上面是 {} 个用户应用。要精确名字就用 bundle id 给 app 参数。\n",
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
    if data.get("paused").and_then(Value::as_bool).unwrap_or(false) {
        out.push_str("**已暂停：你正在操作这台电脑**（点菜单栏的 Laji 图标或浮层上的「继续」恢复；write 会返回 user_took_over）\n");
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
                        "  [{i}] 「{}」 {}x{} @{},{}\n",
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
        "write" => render_write(data),
        "screenshot" => {
            let path = data.get("path").and_then(Value::as_str).unwrap_or("");
            let bytes = data.get("bytes").and_then(Value::as_i64).unwrap_or(0);
            format!(
                "截图已落盘：{path}（{} KB）。要看内容用 read_file 读这个路径；不要为了看一眼连拍多张。\n",
                bytes / 1024
            )
        }
        "shadow" => render_shadow(data),
        "cdp" => render_cdp(data),
        "status" => render_status(data),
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
        "builtin:computer_use"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Drive other macOS apps through the accessibility tree: list running apps, \
inspect a window's controls, then click / type / press keys on them. Works on any app (native, \
Electron, browser chrome). Read first (`read`), then act with the printed index or a control name. \
Every call is a real action on the user's screen; a menu-bar item plus a floating pill show what is being driven, and the moment the human touches mouse or keyboard the driver stops and `write` returns `user_took_over` until they press 继续 (or you pass force=true)."
                .into(),
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "op": {
                        "type": "string",
                        "enum": ["status", "list_apps", "get_app", "read", "write", "screenshot", "shadow", "cdp", "policy", "resume"],
                        "description": "status: permission check (includes paused). list_apps: running apps. get_app: windows of one app. read: control tree of a window (returns numbered rows). write: click/type/key on one control. screenshot: save window PNG to a path. shadow: move an app's window onto a private virtual display that the user cannot see, so you can work there without touching their screen (action=on/off/off_all/status). cdp: drive an Electron/Chromium app through its DevTools protocol instead of accessibility — read its DOM as numbered rows and click/type by selector, works even when the accessibility tree is an empty shell (action=status/enable/read/click/type/key/eval). policy: read or change the打扰档位 (action=status/set with level=none/notify/allow; allow is the演示档 that permits抬窗/抢前台, the change persists to ~/.laji/cu.json). resume: clear a user_took_over pause."
                    },
                    "app": {
                        "type": "string",
                        "description": "Target app: bundle id (com.google.Chrome), app name (Google Chrome / 访达), or pid. Omit for the frontmost app."
                    },
                    "window": {
                        "type": "integer",
                        "description": "Window index from get_app (default 0)"
                    },
                    "index": {
                        "type": "integer",
                        "description": "Control number printed by the latest read, e.g. 7 for `[7] Button \"保存\"`"
                    },
                    "snapshot": {
                        "type": "string",
                        "description": "Snapshot id (s1, s2…) the index belongs to; defaults to the newest for this app"
                    },
                    "action": {
                        "type": "string",
                        "enum": ["click", "doubleclick", "rightclick", "click_at", "type", "key", "set_value", "scroll", "focus", "on", "off", "off_all", "status", "enable", "read", "eval"],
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
                        "description": "Text to type or set (type / set_value)"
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
                    "selector": {
                        "type": "string",
                        "description": "cdp only: CSS selector, used instead of index/name"
                    },
                    "level": {
                        "type": "string",
                        "enum": ["none", "notify", "allow"],
                        "description": "policy set only: target打扰档位. none = read-only, notify = can click but not raise windows/steal focus, allow = full (演示档, use only when the task genuinely needs the front)"
                    }
                },
                "required": ["op"]
            }),
            kind: ToolKind::Execute,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        _workspace: &Path,
    ) -> laji_core::AgentResult<ToolInvocationResult> {
        let args: Args = parse_args(arguments_json)?;
        if args.op == "shadow"
            && !matches!(args.action.as_deref(), Some("off_all") | Some("status") | Some("clear"))
            && args.app.is_none()
        {
            return Ok(err_output("shadow 需要 app（action=on/off 时），或者用 action=off_all / status"));
        }
        if args.op == "write" && args.action.is_none() {
            return Ok(err_output("write 需要 action（click / type / key / set_value / scroll / focus）"));
        }
        let data = match self.call(&args).await {
            Ok(d) => d,
            Err(msg) => return Ok(err_output(msg)),
        };
        Ok(ok_output(truncate_output(render(&args.op, &data))))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn shadow_is_offered_and_explained() {
        let def = ComputerUseTool::new().definition();
        let ops = &def.parameters_schema["properties"]["op"]["enum"];
        assert!(ops.to_string().contains("shadow"), "{ops}");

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