//! `run_terminal` 前置守卫：禁止 shell 替代 `read_file` / `grep` / `glob`（对齐 Cursor + Claude Code PreToolUse）。
//!
//! # 判定边界（唯一权威口径，勿改语义而不改这里）
//!
//! 判据是**语句的首要意图**，不是命令里出现了哪些字符串：
//!
//! 1. 按顶层 `;` / `&&` / `||` / 换行切分语句（`|` **不**切分——它是一条流水线；
//!    引号内与 `()` `{}` `[]` 内不切）；
//! 2. 取每条语句的**首动词**（剥 `powershell -Command` / `cmd /c` 包装、`VAR=x` 赋值、`sudo`/`env`/`command`/`&` 调用符，
//!    再取 basename 并去掉 `.exe`/`.cmd`）；
//! 3. 首动词属于**纯读/搜动词**（`cat`/`type`/`get-content`/`head`/`tail`/`sed -n`/`grep`/`rg`/`findstr`/
//!    `find`/`get-childitem`/`select-string`）→ 该语句是「读」；
//! 4. 其余一律是「执行」——**包括**首动词是构建/包管理器（`npx`/`npm`/`cargo`/`git`/`go`/`node`…），
//!    也包括**管道尾部只做输出整形**的 `| Select-Object -First N`、`| head -n N`、`| tail -n N`。
//!
//! 裁决：
//! - 单语句且能改写 → 改写为对应 builtin（`cat f` → `read_file`、`grep x` → `grep`、`find -name` → `glob`…）；
//! - 单语句但改不了 → 拒绝并回灌 builtin 提示；
//! - 多语句中任一条是「读」→ 拒绝（不改写：改写会改变复合语义）；
//! - 含顶屑管道的「读」语句，在 `[tools.shell_guard].allow_piped_reads = true`（默认）时放行；
//! - 旁路（把读到的源码 dump 到 `.scratch-*` / `.tmp-*` / `.laji/tool-results/`）恒拒绝。

use laji_core::ShellGuardSection;
use regex::Regex;
use serde_json::json;

/// 对 `run_terminal.command` 的判定结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShellGuardVerdict {
    /// 允许执行 shell。
    Allow,
    /// 拒绝并回灌可执行的 builtin 提示。
    Deny { message: String },
    /// 内部转调 `builtin:read_file`（不启动 shell）。
    RedirectReadFile {
        path: String,
        offset: Option<u32>,
        limit: Option<u32>,
    },
    /// 内部转调 `builtin:grep`。
    RedirectGrep {
        pattern: String,
        path: Option<String>,
        glob: Option<String>,
        case_insensitive: Option<bool>,
    },
    /// 内部转调 `builtin:glob`。
    RedirectGlob {
        pattern: String,
        path: Option<String>,
    },
}

/// GUI 注入检查独立于文件工具策略。
pub fn evaluate(command: &str, cfg: &ShellGuardSection) -> ShellGuardVerdict {
    // 禁止通过 PowerShell/脚本绕过 computer_use 的焦点与安全保护直接注入 GUI 键鼠事件。
    if is_gui_automation_bypass(command) {
        return ShellGuardVerdict::Deny {
            message: "Rejected: direct GUI input injection (SendKeys / SetForegroundWindow / mouse_event / keybd_event) via run_terminal bypasses desktop focus safety. Use `builtin:computer_use` instead.".into(),
        };
    }
    if !cfg.enforce_dedicated_file_tools {
        return ShellGuardVerdict::Allow;
    }
    let cmd = normalize_command(command.trim());
    if cmd.is_empty() {
        return ShellGuardVerdict::Allow;
    }

    let statements: Vec<String> = split_statements(&cmd)
        .into_iter()
        .map(|st| normalize_command(&st))
        .collect();

    // 只有"整条命令就是一个语句"时才做改写：多语句改写会改变复合语义。
    if statements.len() == 1 {
        // 含 PowerShell 读文件管道；不要因 `|` 过早 Allow。
        for result in [
            try_get_content_pipeline(&cmd),
            try_get_content_foreach(&cmd),
            try_sed_range(&cmd),
            try_head(&cmd),
            try_tail(&cmd),
            try_cat_or_type(&cmd),
            try_get_content(&cmd),
            try_grep_or_rg(&cmd),
            try_find_name(&cmd),
        ] {
            if let Some(v) = result {
                return v;
            }
        }
    }

    // 逐语句按首动词判定「读」；管道尾部（Select-Object / head / tail）是输出整形，不是读。
    for stmt in &statements {
        let stmt = stmt.trim();
        if stmt.is_empty() {
            continue;
        }
        if is_read_statement(stmt) {
            // 管道读：按配置放行，交给 shell（文档语义见 `ShellGuardSection::allow_piped_reads`）。
            if cfg.allow_piped_reads && has_top_level_pipe(stmt) {
                continue;
            }
            return deny_read_substitute(stmt);
        }
    }

    if laji_core::is_side_channel_bypass(&cmd) {
        return deny_side_channel_bypass(&cmd);
    }
    ShellGuardVerdict::Allow
}

/// 剥 `powershell -Command "…"` 外层；取 `;` 后最后的 Get-Content 语句。
fn normalize_command(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    if let Some(pos) = s.rfind(';') {
        let tail = s[pos + 1..].trim();
        // 注意：必须用 `get` 做字节边界安全切片——中文路径直接 `tail[..11]` 会 panic。
        if tail
            .get(..11)
            .is_some_and(|p| p.eq_ignore_ascii_case("get-content"))
        {
            s = tail.to_string();
        }
    }
    for _ in 0..4 {
        if let Some(inner) = unwrap_powershell_wrapper(&s).or_else(|| unwrap_cmd_wrapper(&s)) {
            s = inner;
        } else {
            break;
        }
    }
    s
}

fn unwrap_powershell_wrapper(cmd: &str) -> Option<String> {
    let trimmed = cmd.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("powershell") || lower.starts_with("pwsh")) {
        return None;
    }
    let idx = lower.find("-command")?;
    let after = trimmed[idx + "-command".len()..].trim();
    unquote_shell_arg(after)
}

/// 剥 `cmd /c "…"` 外层（`/d` `/s` 等开关顺序无关）。
///
/// 与 `powershell -Command` 同类：不剥的话首动词是 `cmd`，`cmd /c type x` 会被判成
/// 「执行」而不是「用 shell 代替 read_file」。
fn unwrap_cmd_wrapper(cmd: &str) -> Option<String> {
    let trimmed = cmd.trim();
    let head_end = trimmed.find(char::is_whitespace)?;
    let head = trimmed[..head_end].to_ascii_lowercase();
    let head = head
        .rsplit(|c| c == '/' || c == '\\')
        .next()
        .unwrap_or(&head);
    let head = head.strip_suffix(".exe").unwrap_or(head);
    if !matches!(head, "cmd" | "command") {
        return None;
    }
    let rest = &trimmed[head_end..];
    let lower = rest.to_ascii_lowercase();
    let idx = lower.find("/c")?;
    let after = &rest[idx + 2..];
    // `/c` 必须自成开关，否则只是某个参数的一部分。
    if !after.is_empty() && !after.starts_with(char::is_whitespace) {
        return None;
    }
    let after = after.trim();
    if after.is_empty() {
        return None;
    }
    unquote_shell_arg(after)
}

fn unquote_shell_arg(s: &str) -> Option<String> {
    let s = s.trim();
    if s.len() >= 2 {
        if (s.starts_with('"') && s.ends_with('"')) || (s.starts_with('\'') && s.ends_with('\'')) {
            return Some(unquote(s));
        }
    }
    Some(s.to_string())
}

/// 顶层语句切分：`;` / `&&` / `||` / 换行 分隔语句；`|` 是**一条流水线**，不切分。
/// 引号内、以及 `()` `{}` `[]` 内的分隔符都不算（`ForEach-Object { $i++; … }` 是一个语句）。
fn split_statements(cmd: &str) -> Vec<String> {
    let chars: Vec<char> = cmd.chars().collect();
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut depth: i32 = 0;
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        match quote {
            Some(q) if ch == q => {
                quote = None;
                cur.push(ch);
            }
            Some(_) => cur.push(ch),
            None if ch == '"' || ch == '\'' => {
                quote = Some(ch);
                cur.push(ch);
            }
            None if ch == '(' || ch == '{' || ch == '[' => {
                depth += 1;
                cur.push(ch);
            }
            None if ch == ')' || ch == '}' || ch == ']' => {
                depth = (depth - 1).max(0);
                cur.push(ch);
            }
            None if depth == 0 && (ch == ';' || ch == '\n' || ch == '\r') => {
                out.push(std::mem::take(&mut cur));
            }
            None if depth == 0 && (ch == '&' || ch == '|') && chars.get(i + 1) == Some(&ch) => {
                out.push(std::mem::take(&mut cur));
                i += 1;
            }
            None => cur.push(ch),
        }
        i += 1;
    }
    out.push(cur);
    out
}

/// 是否存在顶层（引号外、括号外）的 `|`。
fn has_top_level_pipe(cmd: &str) -> bool {
    let mut quote: Option<char> = None;
    let mut depth: i32 = 0;
    for ch in cmd.chars() {
        match quote {
            Some(q) if ch == q => quote = None,
            Some(_) => {}
            None if ch == '"' || ch == '\'' => quote = Some(ch),
            None if ch == '(' || ch == '{' || ch == '[' => depth += 1,
            None if ch == ')' || ch == '}' || ch == ']' => depth = (depth - 1).max(0),
            None if ch == '|' && depth == 0 => return true,
            None => {}
        }
    }
    false
}

/// 该语句的首要意图是不是「读文件内容 / 搜文本 / 枚举文件」。
///
/// **只看首动词**：管道尾部的 `Select-Object` / `head` / `tail` 是输出整形，不是读。
fn is_read_statement(stmt: &str) -> bool {
    let Some(head) = head_executable(stmt) else {
        return false;
    };
    match head.as_str() {
        "cat" | "type" | "get-content" | "head" | "tail" => true,
        // `sed` 只在范围读形态（`-n '1,58p'`）算读；纯替换 `sed 's/a/b/'` 是文本变换，放行。
        "sed" => stmt.contains("-n"),
        "grep" | "rg" | "findstr" | "select-string" | "find" | "get-childitem"
        | "select-object" => true,
        _ => false,
    }
}

/// 取语句的首个可执行 token 的小写 basename。
///
/// 依次剥掉：PowerShell 包装、环境赋值 `VAR=value`、前缀命令（`sudo`/`env`/`command`/`exec`/`time`/
/// `nohup`/`nice`/`xargs`）、调用符（`&`/`.`），再去掉 `.exe`/`.cmd`/`.bat`/`.ps1` 后缀。
fn head_executable(stmt: &str) -> Option<String> {
    let mut s = stmt.trim().to_string();
    for _ in 0..4 {
        match unwrap_powershell_wrapper(&s) {
            Some(inner) => s = inner,
            None => break,
        }
    }
    for tok in split_shell_tokens(&s) {
        let t = tok.trim();
        if t.is_empty() {
            continue;
        }
        // 环境赋值 `VAR=value`
        if let Some(eq) = t.find('=') {
            let name = &t[..eq];
            let valid = !name.is_empty()
                && name
                    .chars()
                    .next()
                    .map_or(false, |c| c.is_ascii_alphabetic() || c == '_')
                && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
            if valid {
                continue;
            }
        }
        let lower = t.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "sudo" | "env" | "command" | "exec" | "time" | "nohup" | "nice" | "xargs" | "&" | "."
        ) {
            continue;
        }
        let base = lower
            .rsplit(|c| c == '/' || c == '\\')
            .next()
            .unwrap_or(lower.as_str())
            .to_string();
        let base = ["exe", "cmd", "bat", "ps1"]
            .iter()
            .find_map(|ext| base.strip_suffix(&format!(".{ext}")).map(str::to_string))
            .unwrap_or(base);
        return Some(base);
    }
    None
}

fn is_gui_automation_bypass(cmd: &str) -> bool {
    let lower = cmd.to_ascii_lowercase();
    [
        "sendkeys",
        "sendwait(",
        "setforegroundwindow",
        "mouse_event",
        "keybd_event",
        "wscript.shell",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn deny_side_channel_bypass(cmd: &str) -> ShellGuardVerdict {
    ShellGuardVerdict::Deny {
        message: format!(
            "Rejected: do not copy workspace sources to `.scratch-*`, `.tmp-*`, or `.laji/tool-results/` to bypass read tools.\n\
             Command: {cmd}\n\
             Use `builtin:read_file`, `builtin:grep`, or `builtin:read_tool_artifact` on spill paths only."
        ),
    }
}

fn deny_read_substitute(cmd: &str) -> ShellGuardVerdict {
    ShellGuardVerdict::Deny {
        message: format!(
            "Rejected: this statement's primary job is reading or searching files, which must not go through run_terminal.\n\
             Command: {cmd}\n\
             Use `builtin:read_file` (offset/limit), `builtin:grep`, or `builtin:glob` instead.\n\
             Shell is for execution, not for reading: builds, tests, lint, git, package runners and env probes are all allowed \
             (e.g. `npm run build`, `cargo test 2>&1 | Select-Object -Last 20`, `node --version`).\n\
             Host policy: dedicated read/search tools are required."
        ),
    }
}

/// `Get-Content … | Select-Object -Skip/-First` → read_file offset/limit。
fn try_get_content_pipeline(cmd: &str) -> Option<ShellGuardVerdict> {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(
            r#"(?i)^Get-Content\s+(?P<path>(?:-(?:Path|LiteralPath|Raw)\s+)?(?:'[^']+'|"[^"]+"|[^\s|]+))(?:\s+-Encoding\s+\w+)?\s*\|\s*Select-Object\b(?P<select>.*)$"#,
        )
        .unwrap()
    });
    let c = re.captures(cmd)?;
    let path = extract_get_content_path(c.name("path")?.as_str());
    if path.is_empty() {
        return None;
    }
    let select = c.name("select").map(|m| m.as_str()).unwrap_or("");
    let skip = regex_capture_u32(select, r"(?i)-Skip\s+(\d+)");
    let first = regex_capture_u32(select, r"(?i)-First\s+(\d+)");
    let offset = skip.map(|s| s.saturating_add(1)).or(Some(1));
    Some(redirect_read(&path, offset, first))
}

fn try_sed_range(cmd: &str) -> Option<ShellGuardVerdict> {
    static RE_RANGE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    static RE_SINGLE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re_range = RE_RANGE.get_or_init(|| {
        Regex::new(r#"(?i)^sed\s+-n\s+['"]?(\d+)\s*,\s*(\d+)p['"]?\s+(.+)$"#).unwrap()
    });
    let re_single = RE_SINGLE
        .get_or_init(|| Regex::new(r#"(?i)^sed\s+-n\s+['"]?(\d+)p['"]?\s+(.+)$"#).unwrap());
    if let Some(c) = re_range.captures(cmd) {
        let start: u32 = c.get(1)?.as_str().parse().ok()?;
        let end: u32 = c.get(2)?.as_str().parse().ok()?;
        let path = unquote(c.get(3)?.as_str());
        if path.is_empty() {
            return None;
        }
        let limit = end.saturating_sub(start).saturating_add(1);
        return Some(redirect_read(&path, Some(start), Some(limit)));
    }
    if let Some(c) = re_single.captures(cmd) {
        let line: u32 = c.get(1)?.as_str().parse().ok()?;
        let path = unquote(c.get(2)?.as_str());
        if path.is_empty() {
            return None;
        }
        return Some(redirect_read(&path, Some(line), Some(1)));
    }
    None
}

fn try_head(cmd: &str) -> Option<ShellGuardVerdict> {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?i)^head\s+(?:-n\s+)?(\d+)\s+(.+)$").unwrap());
    let c = re.captures(cmd)?;
    let n: u32 = c.get(1)?.as_str().parse().ok()?;
    let path = unquote(c.get(2)?.as_str());
    if path.is_empty() {
        return None;
    }
    Some(redirect_read(&path, Some(1), Some(n)))
}

fn try_tail(cmd: &str) -> Option<ShellGuardVerdict> {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?i)^tail\s+(?:-n\s+)?(\d+)\s+(.+)$").unwrap());
    let c = re.captures(cmd)?;
    let _n: u32 = c.get(1)?.as_str().parse().ok()?;
    let path = unquote(c.get(2)?.as_str());
    if path.is_empty() {
        return None;
    }
    Some(deny(
        "tail",
        &format!(
            "Try: read_file(path={path:?}) with offset from file length, or read in chunks with offset/limit."
        ),
    ))
}

fn try_cat_or_type(cmd: &str) -> Option<ShellGuardVerdict> {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?i)^(?:cat|type)\s+([^|;&>]+)$").unwrap());
    let c = re.captures(cmd)?;
    let path = unquote(c.get(1)?.as_str());
    if path.is_empty() || path.starts_with('-') {
        return None;
    }
    Some(redirect_read(&path, None, None))
}

fn try_get_content(cmd: &str) -> Option<ShellGuardVerdict> {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(
            r#"(?i)^Get-Content\s+(?P<path>(?:-(?:Path|LiteralPath|Raw)\s+)?(?:'[^']+'|"[^"]+"|[^\s|]+))(?:\s+-Encoding\s+\w+)?(?:\s+-(?:TotalCount|Head)\s+(?<n>\d+))?\s*$"#,
        )
        .unwrap()
    });
    let c = re.captures(cmd)?;
    let path = extract_get_content_path(c.name("path")?.as_str());
    if path.is_empty() {
        return None;
    }
    if let Some(n) = c.name("n").and_then(|m| m.as_str().parse::<u32>().ok()) {
        return Some(redirect_read(&path, Some(1), Some(n)));
    }
    Some(redirect_read(&path, None, None))
}

/// `Get-Content … | ForEach-Object { $i++; "$i|$_" }` → read_file（模型用 shell 加行号）。
fn try_get_content_foreach(cmd: &str) -> Option<ShellGuardVerdict> {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(
            r#"(?i)^Get-Content\s+(?P<path>(?:-(?:Path|LiteralPath|Raw)\s+)?(?:'[^']+'|"[^"]+"|[^\s|]+))(?:\s+-Encoding\s+\w+)?\s*\|\s*ForEach-Object\b"#,
        )
        .unwrap()
    });
    let c = re.captures(cmd)?;
    let path = extract_get_content_path(c.name("path")?.as_str());
    if path.is_empty() {
        return None;
    }
    Some(redirect_read(&path, None, None))
}

fn extract_get_content_path(raw: &str) -> String {
    let mut p = raw.trim().to_string();
    for prefix in ["-LiteralPath", "-Path", "-Raw"] {
        if p.len() > prefix.len() && p[..prefix.len()].eq_ignore_ascii_case(prefix) {
            p = p[prefix.len()..].trim().to_string();
            break;
        }
    }
    unquote(&p)
}

fn regex_capture_u32(haystack: &str, pattern: &str) -> Option<u32> {
    let re = Regex::new(pattern).ok()?;
    re.captures(haystack)?.get(1)?.as_str().parse().ok()
}

fn try_grep_or_rg(cmd: &str) -> Option<ShellGuardVerdict> {
    static RE_RG: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    static RE_GREP: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    static RE_FINDSTR: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re_rg = RE_RG.get_or_init(|| {
        Regex::new(r"(?i)^rg\s+(?:-[a-zA-Z0-9]+(?:=\S+|\s+\S+)?\s+)*(.+)$").unwrap()
    });
    let re_grep =
        RE_GREP.get_or_init(|| Regex::new(r"(?i)^grep\s+(?:-[a-zA-Z]+\s+)*(.+)$").unwrap());
    let re_findstr = RE_FINDSTR
        .get_or_init(|| Regex::new(r"(?i)^findstr(?:\.exe)?\s+(?:/[a-zA-Z]+\s+)*(.+)$").unwrap());

    if let Some(c) = re_rg.captures(cmd) {
        return parse_grep_tail(c.get(1)?.as_str(), false);
    }
    if let Some(c) = re_grep.captures(cmd) {
        return parse_grep_tail(c.get(1)?.as_str(), true);
    }
    if let Some(c) = re_findstr.captures(cmd) {
        return parse_grep_tail(c.get(1)?.as_str(), true);
    }
    None
}

fn parse_grep_tail(tail: &str, from_grep: bool) -> Option<ShellGuardVerdict> {
    let parts = split_shell_tokens(tail);
    if parts.is_empty() {
        return None;
    }
    let mut recursive = false;
    let mut case_insensitive: Option<bool> = None;
    let mut glob: Option<String> = None;
    let mut path: Option<String> = None;
    let mut pattern: Option<String> = None;
    let mut i = 0;
    while i < parts.len() {
        let p = &parts[i];
        if from_grep && (p == "-r" || p == "-R" || p == "--recursive") {
            recursive = true;
            i += 1;
            continue;
        }
        if p == "-i" || p == "--ignore-case" {
            case_insensitive = Some(true);
            i += 1;
            continue;
        }
        if p == "-n" || p == "--line-number" {
            i += 1;
            continue;
        }
        if p.starts_with("--glob=") {
            glob = Some(
                p.trim_start_matches("--glob=")
                    .trim_matches('"')
                    .to_string(),
            );
            i += 1;
            continue;
        }
        if p.starts_with('-') && p.len() > 1 {
            // 跳过其它 grep/rg 开关（-A、-B、-C、--type 等）；复合用法应走管道 Allow。
            i += 1;
            continue;
        }
        if pattern.is_none() {
            pattern = Some(unquote(p));
            i += 1;
            continue;
        }
        path = Some(unquote(p));
        i += 1;
        break;
    }
    let pattern = pattern?;
    if pattern.is_empty() {
        return None;
    }
    if path.is_none() && recursive {
        path = Some(".".into());
    }
    Some(ShellGuardVerdict::RedirectGrep {
        pattern,
        path,
        glob,
        case_insensitive,
    })
}

fn try_find_name(cmd: &str) -> Option<ShellGuardVerdict> {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?i)^find\s+(?:\S+\s+)?-name\s+(.+)$").unwrap());
    let c = re.captures(cmd)?;
    let raw = unquote(c.get(1)?.as_str());
    if raw.is_empty() {
        return None;
    }
    let pattern = if raw.contains('/') || raw.contains('\\') {
        raw
    } else {
        format!("**/{raw}")
    };
    Some(ShellGuardVerdict::RedirectGlob {
        pattern,
        path: None,
    })
}

fn redirect_read(path: &str, offset: Option<u32>, limit: Option<u32>) -> ShellGuardVerdict {
    ShellGuardVerdict::RedirectReadFile {
        path: path.to_string(),
        offset,
        limit,
    }
}

fn deny(tool: &str, hint: &str) -> ShellGuardVerdict {
    ShellGuardVerdict::Deny {
        message: format!(
            "Rejected: use dedicated builtin tools instead of shell for `{tool}`.\n\
             {hint}\n\
             Host policy: dedicated read/search tools are required."
        ),
    }
}

fn unquote(s: &str) -> String {
    let s = s.trim();
    if s.len() >= 2 {
        if (s.starts_with('"') && s.ends_with('"')) || (s.starts_with('\'') && s.ends_with('\'')) {
            return s[1..s.len() - 1].to_string();
        }
    }
    s.to_string()
}

/// 粗粒度 token 切分：够用于 grep/rg 尾参，不跑完整 shell 语法。
fn split_shell_tokens(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    for ch in s.chars() {
        match quote {
            Some(q) if ch == q => {
                quote = None;
                out.push(cur.clone());
                cur.clear();
            }
            Some(_) => cur.push(ch),
            None if ch == '"' || ch == '\'' => quote = Some(ch),
            None if ch.is_whitespace() => {
                if !cur.is_empty() {
                    out.push(cur.clone());
                    cur.clear();
                }
            }
            None => cur.push(ch),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// 将 Redirect*  verdict 转为 builtin 工具 JSON 参数（供 `run_terminal` 内部转调）。
pub fn redirect_tool_call(verdict: &ShellGuardVerdict) -> Option<(&'static str, String)> {
    match verdict {
        ShellGuardVerdict::RedirectReadFile {
            path,
            offset,
            limit,
        } => {
            let mut v = json!({ "path": path });
            if let Some(o) = offset {
                v["offset"] = json!(o);
            }
            if let Some(l) = limit {
                v["limit"] = json!(l);
            }
            Some(("builtin:read_file", v.to_string()))
        }
        ShellGuardVerdict::RedirectGrep {
            pattern,
            path,
            glob,
            case_insensitive,
        } => {
            let mut v = json!({ "pattern": pattern });
            if let Some(p) = path {
                v["path"] = json!(p);
            }
            if let Some(g) = glob {
                v["glob"] = json!(g);
            }
            if let Some(ci) = case_insensitive {
                v["case_insensitive"] = json!(ci);
            }
            Some(("builtin:grep", v.to_string()))
        }
        ShellGuardVerdict::RedirectGlob { pattern, path } => {
            let mut v = json!({ "pattern": pattern });
            if let Some(p) = path {
                v["path"] = json!(p);
            }
            Some(("builtin:glob", v.to_string()))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ShellGuardSection;

    fn cfg() -> ShellGuardSection {
        ShellGuardSection::default()
    }

    fn disabled() -> ShellGuardSection {
        ShellGuardSection {
            enforce_dedicated_file_tools: false,
            ..Default::default()
        }
    }

    #[test]
    fn sed_range_redirects_to_read_file() {
        assert_eq!(
            evaluate(
                "sed -n '1,58p' saascrmplatformtest-module1/src/main/java/Foo.java",
                &cfg(),
            ),
            ShellGuardVerdict::RedirectReadFile {
                path: "saascrmplatformtest-module1/src/main/java/Foo.java".into(),
                offset: Some(1),
                limit: Some(58),
            }
        );
    }

    #[test]
    fn cat_and_type_redirect() {
        assert_eq!(
            evaluate("cat README.md", &cfg()),
            ShellGuardVerdict::RedirectReadFile {
                path: "README.md".into(),
                offset: None,
                limit: None,
            }
        );
        assert_eq!(
            evaluate("type README.md", &cfg()),
            ShellGuardVerdict::RedirectReadFile {
                path: "README.md".into(),
                offset: None,
                limit: None,
            }
        );
    }

    #[test]
    fn head_redirects_with_limit() {
        assert_eq!(
            evaluate("head -n 100 deps.rs", &cfg()),
            ShellGuardVerdict::RedirectReadFile {
                path: "deps.rs".into(),
                offset: Some(1),
                limit: Some(100),
            }
        );
    }

    #[test]
    fn grep_recursive_redirect() {
        let v = evaluate("grep -r TODO src", &cfg());
        assert_eq!(
            v,
            ShellGuardVerdict::RedirectGrep {
                pattern: "TODO".into(),
                path: Some("src".into()),
                glob: None,
                case_insensitive: None,
            }
        );
    }

    #[test]
    fn piped_command_allowed() {
        assert_eq!(
            evaluate("git log --oneline -5 | grep fix", &cfg()),
            ShellGuardVerdict::Allow
        );
    }

    // ---- 回归：判定必须看"首动词"，不能看整条命令里出现了什么字符串 ----

    /// 构建命令 + 输出截断（PowerShell `Select-Object -First N`）不是读文件。
    #[test]
    fn build_with_piped_output_truncation_allowed() {
        assert_eq!(
            evaluate(
                "npx tsc --noEmit -p packages/laji-ui/tsconfig.json 2>&1 | Select-Object -First 40",
                &cfg(),
            ),
            ShellGuardVerdict::Allow
        );
        assert_eq!(
            evaluate("cargo build 2>&1 | Select-Object -Last 20", &cfg()),
            ShellGuardVerdict::Allow
        );
        assert_eq!(
            evaluate("npm run build 2>&1 | head -n 40", &cfg()),
            ShellGuardVerdict::Allow
        );
    }

    /// 环境探测（首语句是 `node --version`）不该因为后面跟了 `Get-ChildItem` 就被整条拒绝。
    #[test]
    fn env_probe_with_trailing_enumeration_allowed() {
        assert_eq!(
            evaluate(
                r#"node --version; npm --version; Get-ChildItem -Path packages\laji-ui\node_modules\.bin -Filter "tsc*" -ErrorAction SilentlyContinue | Select-Object -First 5 -ExpandProperty Name"#,
                &cfg(),
            ),
            ShellGuardVerdict::Allow
        );
    }

    /// 纯构建命令（无管道）——截图里第 2 条，本来就应该放行去跑，由 exit code 说话。
    #[test]
    fn plain_build_allowed() {
        assert_eq!(
            evaluate("npx tsc --noEmit -p packages/laji-ui/tsconfig.json", &cfg()),
            ShellGuardVerdict::Allow
        );
    }

    /// 多语句里出现纯读语句（无管道可推卸）→ 仍要拒绝。
    #[test]
    fn multi_statement_pure_read_still_denied() {
        match evaluate("cat a.rs; cat b.rs", &cfg()) {
            ShellGuardVerdict::Deny { message } => {
                assert!(message.contains("read_file"), "{message}");
            }
            other => panic!("expected Deny, got {other:?}"),
        }
        // 换行同样是语句分隔符。
        match evaluate("echo start\ncat a.rs", &cfg()) {
            ShellGuardVerdict::Deny { message } => {
                assert!(message.contains("read_file"), "{message}");
            }
            other => panic!("expected Deny, got {other:?}"),
        }
    }

    /// `allow_piped_reads = false` 时，管道读也必须拒绝（此前该配置项是死代码）。
    #[test]
    fn piped_read_denied_when_allow_piped_reads_disabled() {
        let strict = ShellGuardSection {
            allow_piped_reads: false,
            ..Default::default()
        };
        assert_eq!(
            evaluate("cat f.rs | grep foo", &cfg()),
            ShellGuardVerdict::Allow
        );
        match evaluate("cat f.rs | grep foo", &strict) {
            ShellGuardVerdict::Deny { message } => {
                assert!(message.contains("read_file"), "{message}");
            }
            other => panic!("expected Deny, got {other:?}"),
        }
    }

    /// 语句切分不得被 `{}` 内的 `;` 打断（PowerShell 脚本块属于同一条流水线）。
    #[test]
    fn for_each_script_block_semicolon_does_not_split_statement() {
        // 回归：`ForEach-Object { $i++; … }` 里的 `;` 曾被当作语句分隔符，
        // 导致整条命令被当成两条语句而跳过改写路径。
        assert_eq!(
            evaluate(
                r#"Get-Content 'foo.java' | ForEach-Object { $i++; "$i|$_" }"#,
                &cfg(),
            ),
            ShellGuardVerdict::RedirectReadFile {
                path: "foo.java".into(),
                offset: None,
                limit: None,
            }
        );
        // 括号内的 `;` 同理。
        assert_eq!(
            evaluate("(cd src; cat a.rs) | Select-Object -First 3", &cfg()),
            ShellGuardVerdict::Allow
        );
    }

    /// 首动词识别要能穿透包装/赋值/调用符，并取 basename。
    #[test]
    fn head_executable_skips_wrappers_and_takes_basename() {
        assert_eq!(head_executable("  cat  README.md"), Some("cat".into()));
        assert_eq!(
            head_executable("FOO=1 BAR=2 grep -n x f.rs"),
            Some("grep".into())
        );
        assert_eq!(
            head_executable(r#"& "C:\Program Files\nodejs\node.exe" --version"#),
            Some("node".into())
        );
        assert_eq!(
            head_executable("sudo /usr/bin/Get-ChildItem -Recurse"),
            Some("get-childitem".into())
        );
        assert_eq!(
            head_executable("npm run build | tail -5"),
            Some("npm".into())
        );
    }

    /// 中文路径不得触发字节切片 panic（原 `tail[..11]` 会崩）。
    #[test]
    fn normalize_command_handles_non_ascii_path() {
        // 最后一条语句不是 Get-Content，且前缀含中文，旧实现会在 `tail[..11]` panic。
        let verdict = evaluate("npm run build; echo 中文目录/构建完成", &cfg());
        assert_eq!(verdict, ShellGuardVerdict::Allow);
    }

    #[test]
    fn cmd_c_wrapper_is_unwrapped_before_judging() {
        // `cmd /c type <file>` 曾经首动词被判成 `cmd`（非读动词）而放行。
        assert_eq!(
            evaluate(r#"cmd /c type "D:\ws\a.txt""#, &cfg()),
            ShellGuardVerdict::RedirectReadFile {
                path: "D:\\ws\\a.txt".into(),
                offset: None,
                limit: None,
            }
        );
        // `/d` `/s` 等开关与 `/c` 的先后无关。
        assert_eq!(
            evaluate(r#"cmd /d /s /c type "D:\ws\b.txt""#, &cfg()),
            ShellGuardVerdict::RedirectReadFile {
                path: "D:\\ws\\b.txt".into(),
                offset: None,
                limit: None,
            }
        );
        // 包装器剥完仍不是读命令时照旧放行。
        assert_eq!(
            evaluate(r#"cmd /c "cargo build""#, &cfg()),
            ShellGuardVerdict::Allow
        );
    }

    #[test]
    fn powershell_wrapper_get_content_skip_redirects() {
        let cmd = r#"powershell -NoProfile -Command "Get-Content -LiteralPath 'D:\workspace\one\samples\dev-platform-examples\oneplatformtenant01-module1\src\main\java\recloud\oneplatformtenant01\account\service\DemoContactService.java' | Select-Object -Skip 10""#;
        assert_eq!(
            evaluate(cmd, &cfg()),
            ShellGuardVerdict::RedirectReadFile {
                path: "D:\\workspace\\one\\samples\\dev-platform-examples\\oneplatformtenant01-module1\\src\\main\\java\\recloud\\oneplatformtenant01\\account\\service\\DemoContactService.java".into(),
                offset: Some(11),
                limit: None,
            }
        );
    }

    #[test]
    fn get_content_skip_first_redirects() {
        assert_eq!(
            evaluate(
                "Get-Content saascrmplatformtest-module1/src/main/java/Foo.java -Encoding UTF8 | Select-Object -Skip 12 -First 6",
                &cfg(),
            ),
            ShellGuardVerdict::RedirectReadFile {
                path: "saascrmplatformtest-module1/src/main/java/Foo.java".into(),
                offset: Some(13),
                limit: Some(6),
            }
        );
    }

    #[test]
    fn get_content_foreach_redirects() {
        assert!(matches!(
            evaluate(
                "Get-Content 'foo.java' | ForEach-Object { $i++; \"$i|$_\" }",
                &cfg(),
            ),
            ShellGuardVerdict::RedirectReadFile { .. }
        ));
    }

    #[test]
    fn cargo_build_allowed() {
        assert_eq!(
            evaluate("cargo build -p laji-tools", &cfg()),
            ShellGuardVerdict::Allow
        );
    }

    #[test]
    fn get_content_redirects() {
        assert_eq!(
            evaluate("Get-Content -Path Foo.java -TotalCount 58", &cfg()),
            ShellGuardVerdict::RedirectReadFile {
                path: "Foo.java".into(),
                offset: Some(1),
                limit: Some(58),
            }
        );
    }

    #[test]
    fn find_name_redirects_to_glob() {
        assert_eq!(
            evaluate(r#"find . -name "*.java""#, &cfg()),
            ShellGuardVerdict::RedirectGlob {
                pattern: "**/*.java".into(),
                path: None,
            }
        );
    }

    #[test]
    fn desktop_injection_is_blocked_even_without_file_guard() {
        for command in ["powershell -Command [Windows.Forms.SendKeys]::SendWait('a')",
                        "pwsh -Command [Native]::SetForegroundWindow(42)"] {
            assert!(matches!(evaluate(command, &disabled()), ShellGuardVerdict::Deny {..}));
        }
    }

    #[test]
    fn guard_disabled_allows_sed() {
        assert_eq!(
            evaluate("sed -n '1,58p' foo.java", &disabled()),
            ShellGuardVerdict::Allow
        );
    }

    #[test]
    fn scratch_dump_with_readalltext_denied() {
        match evaluate(
            r#"[System.IO.File]::ReadAllText('Foo.java'); [IO.File]::WriteAllText('.scratch-rpc2.txt', $t)"#,
            &cfg(),
        ) {
            ShellGuardVerdict::Deny { message } => {
                assert!(message.contains("scratch"), "{message}");
            }
            other => panic!("expected Deny, got {other:?}"),
        }
    }

    #[test]
    fn echo_to_scratch_without_read_source_allowed() {
        assert_eq!(
            evaluate("echo x > .scratch-x.txt", &cfg()),
            ShellGuardVerdict::Allow
        );
    }

    #[test]
    fn scratch_dump_disabled_allowed() {
        assert_eq!(
            evaluate(
                r#"[IO.File]::ReadAllText('Foo.java'); [IO.File]::WriteAllText('.scratch-rpc2.txt', $t)"#,
                &disabled(),
            ),
            ShellGuardVerdict::Allow
        );
    }

    #[test]
    fn redirect_tool_call_read_file_json() {
        let (name, args) = redirect_tool_call(&ShellGuardVerdict::RedirectGrep {
            pattern: "x".into(),
            path: Some("src".into()),
            glob: None,
            case_insensitive: Some(true),
        })
        .unwrap();
        assert_eq!(name, "builtin:grep");
        assert!(args.contains("\"pattern\":\"x\""));
        assert!(args.contains("\"case_insensitive\":true"));
    }
}
