use std::path::{Component, Path, PathBuf};

use crate::config::data_dir;
use crate::error::{AgentError, AgentResult};

/// 校验并 canonicalize workspace 根目录。
///
/// 拒绝 `/`、`/etc`、`/proc` 等危险根；要求绝对路径且为目录。
pub fn validate_workspace_root(path: &str) -> AgentResult<PathBuf> {
    let p = PathBuf::from(path);
    if !p.is_absolute() {
        return Err(AgentError::InvalidWorkspace(
            "workspace_root must be absolute".into(),
        ));
    }
    let canonical = canonicalize_simplified(&p)
        .map_err(|e| AgentError::InvalidWorkspace(format!("cannot resolve workspace: {e}")))?;
    if !canonical.is_dir() {
        return Err(AgentError::InvalidWorkspace(
            "workspace_root is not a directory".into(),
        ));
    }
    if is_forbidden_root(&canonical) {
        return Err(AgentError::InvalidWorkspace(
            "workspace_root is not allowed".into(),
        ));
    }
    Ok(canonical)
}

/// workspace 在 store（记忆条目 / 任务状态 / 会话摘要）里的键：canonicalize 后的**简化**路径串。
///
/// 必须与 [`validate_workspace_root`] 的返回形态一致（Windows 去掉 `\\?\` verbatim 前缀）。
/// 直接对 `Path::canonicalize()` 的结果取 `to_string_lossy()` 会得到 `\\?\C:\...`，
/// 与 Run 管线用的键**不同域**：同一工作区会分裂成两套记忆条目（digest 写一套、
/// `sync_workspace` 导入另一套），删除一条会被另一套复活。
pub fn workspace_key(root: &Path) -> String {
    canonicalize_simplified(root)
        .unwrap_or_else(|_| root.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

/// 文件系统根、系统目录不允许作为 workspace：工具在其中的写 / 执行等价于无沙箱。
fn is_forbidden_root(canonical: &Path) -> bool {
    // 任何平台：根目录（`/`、`C:\`）都没有父目录。
    if canonical.parent().is_none() {
        return true;
    }
    #[cfg(unix)]
    {
        let s = canonical.to_string_lossy();
        if s.starts_with("/etc") || s.starts_with("/proc") {
            return true;
        }
    }
    #[cfg(windows)]
    {
        if let Ok(system_root) = std::env::var("SystemRoot") {
            let sys = simplify_verbatim(PathBuf::from(system_root));
            if same_path_case_insensitive(canonical, &sys) {
                return true;
            }
        }
    }
    false
}

/// `canonicalize` 并去掉 Windows 的 `\\?\` verbatim 前缀。
///
/// `std::fs::canonicalize` 在 Windows 返回 `\\?\C:\...`；若调用方传入的 workspace 没有该前缀，
/// `Path::starts_with` 会因前缀组件不同而判定为越界。两端都走本函数后比较才成立。
pub(crate) fn canonicalize_simplified(p: &Path) -> std::io::Result<PathBuf> {
    p.canonicalize().map(simplify_verbatim)
}

#[cfg(windows)]
fn simplify_verbatim(p: PathBuf) -> PathBuf {
    use std::path::Prefix;
    let mut components = p.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return p;
    };
    let rest: PathBuf = components.collect();
    match prefix.kind() {
        Prefix::VerbatimDisk(letter) => {
            let mut out = PathBuf::from(format!("{}:\\", letter as char));
            out.push(rest);
            out
        }
        Prefix::VerbatimUNC(server, share) => {
            let mut out = PathBuf::from(format!(
                "\\\\{}\\{}\\",
                server.to_string_lossy(),
                share.to_string_lossy()
            ));
            out.push(rest);
            out
        }
        _ => p,
    }
}

#[cfg(not(windows))]
fn simplify_verbatim(p: PathBuf) -> PathBuf {
    p
}

/// Windows 路径大小写不敏感（NTFS 默认）；`canonicalize` 返回磁盘上的真实大小写，
/// 而 workspace 可能来自用户输入的另一种写法。
#[cfg(windows)]
fn same_path_case_insensitive(a: &Path, b: &Path) -> bool {
    a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
}

/// 去掉 `base` 前缀并返回剩余部分；`path` 不在其下时返回 `None`。
///
/// Windows 上按**组件**（而非整串）做大小写不敏感比较：`C:\ab` 不是 `C:\a` 的子路径。
fn strip_prefix_path(path: &Path, base: &Path) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let mut base_parts = base.components();
        let mut path_parts = path.components();
        loop {
            match base_parts.next() {
                None => return Some(path_parts.collect()),
                Some(expected) => {
                    let actual = path_parts.next()?;
                    if expected.as_os_str().to_string_lossy().to_lowercase()
                        != actual.as_os_str().to_string_lossy().to_lowercase()
                    {
                        return None;
                    }
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        path.strip_prefix(base).ok().map(Path::to_path_buf)
    }
}

/// `child` 是否位于 `root` 之下（含相等）。Windows 上按组件做大小写不敏感比较。
fn is_within(child: &Path, root: &Path) -> bool {
    strip_prefix_path(child, root).is_some()
}

/// 归一化：统一分隔符、去尾斜杠、ASCII 小写，供词法比较使用。
fn normalize_for_compare(path: &str) -> String {
    path.trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase()
}

/// `path` 是否「看起来是绝对路径」：`/…`、`~…` 或 `X:…`。
fn is_absolute_like(p: &str) -> bool {
    p.starts_with('/') || p.starts_with('~') || p.as_bytes().get(1) == Some(&b':')
}

/// **词法判据（SSOT）**：`path` 是否落在 `root` 之外。不触碰文件系统，不解析 symlink。
///
/// 这是安全域（`laji-security` 的 shell 边界闸门）与权限链（`laji-policy` 的 auto-edit
/// 放行）共用的唯一实现。此前判据在三处各写一份，细节已经漂移（`~` 的归属、大小写、
/// `..` 的处理各不相同），会出现「策略层放行、安全层认为越界」这类无法归因的裂缝。
///
/// 判据：
/// - `root` 为空 = 未知工作区 → 一律不判越界（宁可漏报，也不把全部调用误判为越界）；
/// - 相对路径：仅当含 `..` 段时视为可能逃逸（其余默认落在工作区内）；
/// - `~` 前缀：越界（家目录不是工作区）；
/// - 绝对路径（`/…` 或 `X:…`）：先词法折叠（消掉 `.` / `..`）再比较，必须等于 `root`
///   或以 `root/` 为前缀。折叠是必需的：只做字符串前缀比较会让 `/ws/../etc/passwd`
///   因为开头是 `/ws/` 而被判成「工作区内」。
///
/// 比较统一按 ASCII 小写进行。Windows 文件系统不区分大小写，若在 Unix 上改按大小写敏感
/// 判定，同一条路径会因平台给出不同结论，`#[cfg(windows)]` 分支也就永远测不到。
///
/// 注意：这里只做**词法**判断，因此对 symlink 逃逸无能为力。要挡住 symlink 必须用
/// [`resolve_in_workspace`]（解析期）或执行层的内核隔离，不要在本函数里加 IO。
pub fn path_escapes_workspace(path: &str, root: &str) -> bool {
    let p = normalize_for_compare(path);
    let r = normalize_for_compare(root);
    if p.is_empty() || r.is_empty() {
        return false;
    }
    if p == r {
        return false;
    }
    if !is_absolute_like(&p) {
        // 相对路径：`..` 一律视为可能逃逸，且**不做**折叠——中间段可能是 symlink，
        // 只有真正解析（`resolve_in_workspace`）才能定论。
        return p.split('/').any(|seg| seg == "..");
    }
    if p.starts_with('~') {
        return true;
    }
    let simplified = lexical_simplify(&p);
    simplified != r && !simplified.starts_with(&format!("{r}/"))
}

/// 纯词法折叠：消掉 `.` 与 `..`，保留根 / 盘符前缀。
///
/// 借 [`Component`] 而不是手工拼字符串：手工拼接会把 `/ws/a` 变成 `ws/a`，
/// 丢掉前导分隔符后前缀比较就会把「工作区内」误判为越界。
fn lexical_simplify(p: &str) -> String {
    let mut out = PathBuf::new();
    for c in Path::new(p).components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out.to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase()
}

/// 计算 `path` 相对 `workspace` 的展示路径（统一 `/` 分隔，供模型与 UI 阅读）。
///
/// 两侧都先做 verbatim 规范化并**按组件**比较（Windows 大小写不敏感）：`canonicalize()`
/// 返回 `\\?\C:\...`，而 [`resolve_in_workspace`] 返回的路径已剥掉该前缀——调用方若把
/// canonicalize 过的根直接传进来，裸 `strip_prefix` 会因前缀组件不同而失败，于是
/// `FileChange.rel_path`、checkpoint 键、UI 的「改了哪些文件」全部退化成绝对路径。
///
/// `path` 不在 `workspace` 内时返回规范化后的绝对路径：宁可显眼，也不臆造 `../` 相对段。
pub fn relative_to_workspace(workspace: &Path, path: &Path) -> String {
    let root = simplify_verbatim(workspace.to_path_buf());
    let abs = simplify_verbatim(path.to_path_buf());
    let rel = match strip_prefix_path(&abs, &root) {
        Some(rel) => rel,
        None => abs,
    };
    rel.to_string_lossy().replace('\\', "/")
}

/// 将用户路径解析到 workspace 内（跟随 symlink 后仍须在 root 下）。
///
/// 目标可以尚不存在（供 `write_file` 新建）：对最深的已存在祖先做 canonicalize，
/// 再拼接剩余段；剩余段中出现 `..` 一律拒绝，避免借未创建的目录逃逸。
pub fn resolve_in_workspace(workspace: &Path, user_path: &str) -> AgentResult<PathBuf> {
    if user_path.contains('\0') {
        return Err(AgentError::PathEscape("null byte in path".into()));
    }
    if user_path.trim().is_empty() {
        return Err(AgentError::Tool("path must not be empty".into()));
    }
    let joined = if Path::new(user_path).is_absolute() {
        PathBuf::from(user_path)
    } else {
        workspace.join(user_path)
    };

    // 先做词法归一化（消掉 `.` / `..`），这样不存在的尾段里也不会残留 `..`。
    // 词法结果只是中间值：真正的边界判断在 canonicalize 之后。
    let mut normalized = PathBuf::new();
    for c in joined.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    return Err(AgentError::PathEscape(format!(
                        "path escapes filesystem root: {user_path}"
                    )));
                }
            }
            other => normalized.push(other.as_os_str()),
        }
    }

    // 找最深的已存在祖先，canonicalize 它（跟随 symlink），再拼回不存在的尾段。
    let mut existing = normalized.clone();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    while !existing.exists() {
        let Some(name) = existing.file_name() else {
            return Err(AgentError::Tool(format!("path not found: {user_path}")));
        };
        tail.push(name.to_os_string());
        if !existing.pop() {
            return Err(AgentError::Tool(format!("path not found: {user_path}")));
        }
    }
    let mut canonical = canonicalize_simplified(&existing)
        .map_err(|e| AgentError::Tool(format!("cannot resolve {user_path}: {e}")))?;
    for seg in tail.iter().rev() {
        canonical.push(seg);
    }

    // workspace 可能带 `\\?\` 前缀或经 symlink 指向真实路径（如 macOS `/var/folders` →
    // `/private/var/folders`、`/tmp` → `/private/tmp`）；统一 canonicalize 后再比较。
    let workspace = canonicalize_simplified(workspace)
        .unwrap_or_else(|_| simplify_verbatim(workspace.to_path_buf()));
    if !is_within(&canonical, &workspace) {
        return Err(AgentError::PathEscape(format!(
            "path outside workspace: {user_path}"
        )));
    }
    for c in canonical.components() {
        if matches!(c, Component::ParentDir) {
            return Err(AgentError::PathEscape(format!(
                "parent dir segment in path: {user_path}"
            )));
        }
    }
    Ok(canonical)
}

/// 只读附加根：全局技能目录 + 用户在会话里声明的引用目录。
///
/// 用户级安装的技能跨工作区共享，不在工作区内；拖入后选择「引用为只读目录」的外部
/// 文件夹同样如此。读工具需要能看到它们。
/// **写 / 编辑 / patchset 一律不适用** —— 那些仍然只认工作区。
fn extra_read_roots(workspace: &Path) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let ws_verbatim = simplify_verbatim(workspace.to_path_buf());
    for candidate in [
        crate::config::config_dir().join(crate::user_rules::LAJI_SKILLS_DIR),
        crate::config::config_dir().join(crate::user_rules::LAJI_BUILTIN_SKILLS_DIR),
    ] {
        if simplify_verbatim(candidate.clone()) != ws_verbatim && !roots.contains(&candidate) {
            roots.push(candidate);
        }
    }
    for root in declared_read_roots(workspace) {
        if !roots.contains(&root) {
            roots.push(root);
        }
    }
    roots
}

/// 工作区里登记引用目录的状态文件（相对路径）。
const REFERENCE_DIRS_FILE: &str = ".laji/reference-dirs.json";
/// 最多登记多少个引用目录：剩余部分忽略，不把一个盘根塞进读白名单。
const MAX_REFERENCE_DIRS: usize = 8;

/// 引用目录条目：旧格式的 `"path"`（只读）或 `{"path": "…", "mode": "write"}`。
///
/// 两种形态必须同时认：`reference-dirs.json` 是界面状态，老版本写下的裸字符串数组
/// 不能因为升级了一次客户端就整份失效。
#[derive(serde::Deserialize)]
#[serde(untagged)]
enum ReferenceDirEntry {
    Path(String),
    Mode {
        path: String,
        #[serde(default)]
        mode: Option<String>,
    },
}

impl ReferenceDirEntry {
    fn path(&self) -> &str {
        match self {
            Self::Path(p) => p,
            Self::Mode { path, .. } => path,
        }
    }

    /// 只有显式 `mode: "write"` 才升级成可写；其余（含旧格式）一律只读。
    fn writable(&self) -> bool {
        match self {
            Self::Path(_) => false,
            Self::Mode { mode, .. } => mode.as_deref() == Some("write"),
        }
    }
}

#[derive(serde::Deserialize)]
struct ReferenceDirs {
    #[serde(default)]
    dirs: Vec<ReferenceDirEntry>,
}

/// 桌面端写进 `.laji/reference-dirs.json` 的外部目录，按只读根使用。
fn declared_read_roots(workspace: &Path) -> Vec<PathBuf> {
    declared_roots(workspace)
        .into_iter()
        .map(|(path, _)| path)
        .collect()
}

/// 用户显式切成「读写」的引用目录：写路径的附加根。
///
/// 放行依据是 `mode`，由桌面端在用户操作时写盘 —— 模型无法自己扩张这个范围。
/// 另有一个**内置**可写根：全局技能目录（`data_dir()/skills`）。`skill-installer`
/// / `skill-creator` 要往里装技能，写工具（[`resolve_write_path`]）与终端沙箱
/// （engine 把这里的根并进 `extra_writable`）都从此处取范围；目录尚不存在时
/// 也登记——Seatbelt / bwrap 的 subpath 规则不要求目录先存在，安装流程自己 mkdir。
pub fn declared_write_roots(workspace: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = declared_roots(workspace)
        .into_iter()
        .filter(|(_, writable)| *writable)
        .map(|(path, _)| path)
        .collect();
    let skills = data_dir().join("skills");
    // 文件工具的解析要求根目录真实存在（新建文件时最深已存在祖先必须落在根内），
    // 首次安装前可能还没人建过它；这里顺手建好（幂等，失败不阳断解析）。
    let _ = std::fs::create_dir_all(&skills);
    if !out.iter().any(|p| p == &skills) {
        out.push(skills);
    }
    out
}

/// 解析登记表：保留顺序、去重，跳过不合法项。
///
/// 解析失败一律当作没有声明：这个文件是界面状态，坏了不应该让工具全线报错。
/// 只收绝对路径且真实存在的目录，并跳过落在工作区内部的（工作区本来就能访问）。
/// 可写根额外拒绝系统目录与家目录本身 —— 那是把整份账号交出去，不是「多一个目录」。
fn declared_roots(workspace: &Path) -> Vec<(PathBuf, bool)> {
    let Ok(text) = std::fs::read_to_string(workspace.join(REFERENCE_DIRS_FILE)) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<ReferenceDirs>(&text) else {
        return Vec::new();
    };
    let ws = simplify_verbatim(workspace.to_path_buf());
    let mut out: Vec<(PathBuf, bool)> = Vec::new();
    for entry in parsed.dirs.iter().take(MAX_REFERENCE_DIRS) {
        let candidate = PathBuf::from(entry.path().trim());
        if !candidate.is_absolute() {
            continue;
        }
        let Ok(canonical) = canonicalize_simplified(&candidate) else {
            continue;
        };
        if !canonical.is_dir()
            || is_within(&canonical, &ws)
            || out.iter().any(|(p, _)| *p == canonical)
        {
            continue;
        }
        let writable =
            entry.writable() && !is_forbidden_root(&canonical) && !is_home_dir(&canonical);
        out.push((canonical, writable));
    }
    out
}

/// 家目录本身不能作为可写根：等价于放开整份账号文件。
fn is_home_dir(canonical: &Path) -> bool {
    let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) else {
        return false;
    };
    canonicalize_simplified(Path::new(&home))
        .map(|h| simplify_verbatim(h) == simplify_verbatim(canonical.to_path_buf()))
        .unwrap_or(false)
}

/// 读路径解析：先按工作区解析，失败再按只读附加根（全局技能目录、引用目录）解析。
///
/// 全部失败时返回工作区的原始错误，保持 `read_file` / `grep` 的错误文案不变。
/// 仅用于读工具；写路径必须继续使用 [`resolve_in_workspace`]。
/// 完全权限模式下解析工作区外的绝对路径（展开 `~` 并 canonicalize，仍拒绝残留 `..`）。
fn resolve_unrestricted_path(workspace: &Path, user_path: &str) -> AgentResult<PathBuf> {
    let trimmed = user_path.trim();
    if trimmed.is_empty() {
        return Err(AgentError::Tool("empty path".into()));
    }
    let home = || {
        std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
    };
    let expanded = if let Some(rest) = trimmed.strip_prefix("~/") {
        home()
            .map(|h| h.join(rest))
            .unwrap_or_else(|| PathBuf::from(trimmed))
    } else if trimmed == "~" {
        home().unwrap_or_else(|| PathBuf::from(trimmed))
    } else {
        PathBuf::from(trimmed)
    };
    let joined = if expanded.is_absolute() {
        expanded
    } else {
        workspace.join(expanded)
    };
    let mut normalized = PathBuf::new();
    for c in joined.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    return Err(AgentError::PathEscape(format!(
                        "path escapes filesystem root: {user_path}"
                    )));
                }
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    let mut existing = normalized.clone();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    while !existing.exists() {
        let Some(name) = existing.file_name() else {
            return Err(AgentError::Tool(format!("path not found: {user_path}")));
        };
        tail.push(name.to_os_string());
        if !existing.pop() {
            return Err(AgentError::Tool(format!("path not found: {user_path}")));
        }
    }
    let mut canonical = canonicalize_simplified(&existing)
        .map_err(|e| AgentError::Tool(format!("cannot resolve {user_path}: {e}")))?;
    for seg in tail.iter().rev() {
        canonical.push(seg);
    }
    Ok(canonical)
}

pub fn resolve_read_path(workspace: &Path, user_path: &str) -> AgentResult<PathBuf> {
    let extra = extra_read_roots(workspace);
    let res = resolve_in_roots(workspace, &extra, user_path);
    if res.is_err() && crate::current_run().is_some_and(|r| r.unrestricted_fs) {
        return resolve_unrestricted_path(workspace, user_path);
    }
    res
}

/// 写路径解析：先按工作区解析，失败再按「读写」引用目录解析。
///
/// 与 [`resolve_read_path`] 的差别是不能以 `exists()` 作为命中条件 —— `write_file`
/// 要新建文件，目标本来就不存在。这里的判据是「落在这一根之内」。
/// 全部失败时返回工作区的原始错误，保持既有错误文案不变。
pub fn resolve_write_path(workspace: &Path, user_path: &str) -> AgentResult<PathBuf> {
    let primary = resolve_in_workspace(workspace, user_path);
    if primary.is_ok() {
        return primary;
    }
    for root in declared_write_roots(workspace) {
        if let Ok(p) = resolve_in_workspace(&root, user_path) {
            return Ok(p);
        }
    }
    if crate::current_run().is_some_and(|r| r.unrestricted_fs) {
        return resolve_unrestricted_path(workspace, user_path);
    }
    primary
}

/// 多根解析内核：工作区优先，其次逐个尝试只读附加根。
///
/// 注意 [`resolve_in_workspace`] 对**尚不存在**的路径也返回 `Ok`（它同时服务
/// `write_file` 的新建场景），因此这里必须以「文件真实存在」为命中条件，否则
/// 读一个只在附加根里存在的文件会命中工作区里不存在的同名影子路径。
///
/// 全部落空时保留工作区那次的结果（`Err` 原样返回），维持既有错误文案。
pub(crate) fn resolve_in_roots(
    workspace: &Path,
    extra_roots: &[PathBuf],
    user_path: &str,
) -> AgentResult<PathBuf> {
    let workspace_result = resolve_in_workspace(workspace, user_path);
    if let Ok(p) = &workspace_result {
        if p.exists() {
            return Ok(p.clone());
        }
    }
    for root in extra_roots {
        if let Ok(p) = resolve_in_workspace(root, user_path) {
            if p.exists() {
                return Ok(p);
            }
        }
    }
    workspace_result
}

/// 工作区内的运行数据目录名（会话、粘贴件、截图、工具输出、规则、技能）。
pub const LAJI_DIR: &str = ".laji";

/// Build and dependency trees excluded from source search.
pub const SOURCE_SEARCH_EXCLUDED_GLOBS: &[&str] = &[
    "!**/node_modules/**",
    "!**/target/**",
    "!**/dist/**",
    "!**/build/**",
    "!**/.git/**",
    "!**/vendor/**",
];

/// 写在 `.laji/.gitignore` 里的内容：忽略目录内的一切。
const LAJI_SELF_IGNORE: &str = "*\n";

/// 确保 `{workspace}/.laji/` 存在且**整个目录不入库**，返回该目录。
///
/// 目录里是本机运行数据，进版本库只会污染别人的 diff；而用户在哪个仓库里开 Laji
/// 是随机的，不能指望他们的 `.gitignore` 里有这条。所以放一份只含 `*` 的
/// `.laji/.gitignore`：目录内容全被忽略时 git 视其为空目录——不出未跟踪行，
/// `git add .` 也不收。这条规则跟目录走，不依赖工作区此刻是不是 git 仓库
/// （用户之后 `git init` 同样生效），也不碰任何受版本控制的文件。
///
/// 幂等：只在文件缺失时创建。已存在则一律不覆盖——里面若有用户自己加的例外
/// （比如故意放行 `rules/`），那是他们的配置。
pub fn ensure_workspace_laji(root: &Path) -> std::io::Result<PathBuf> {
    let dir = root.join(LAJI_DIR);
    std::fs::create_dir_all(&dir)?;
    let ignore = dir.join(".gitignore");
    if !ignore.exists() {
        std::fs::write(&ignore, LAJI_SELF_IGNORE)?;
    }
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试用 workspace：与 daemon 一样经 `validate_workspace_root`（Windows 上不带 `\\?\` 前缀）。
    fn test_workspace(tmp: &tempfile::TempDir) -> PathBuf {
        validate_workspace_root(&tmp.path().to_string_lossy()).unwrap()
    }

    /// `.laji/` 所有内容都不入库：目录里放一份只含 `*` 的 `.gitignore`。
    /// 这条规则跟目录走，不靠工作区此刻是不是 git 仓库。
    #[test]
    fn ensure_workspace_laji_writes_self_ignore() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = test_workspace(&tmp);
        let dir = ensure_workspace_laji(&ws).unwrap();
        assert_eq!(dir, ws.join(LAJI_DIR));
        assert_eq!(
            std::fs::read_to_string(dir.join(".gitignore")).unwrap(),
            "*\n"
        );
    }

    /// 幂等且不覆盖用户配置：已有 `.gitignore`（哪怕只写了例外）原样保留。
    #[test]
    fn ensure_workspace_laji_keeps_existing_gitignore() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = test_workspace(&tmp);
        let dir = ensure_workspace_laji(&ws).unwrap();
        let ignore = dir.join(".gitignore");
        std::fs::write(&ignore, "*\n!rules/\n").unwrap();
        ensure_workspace_laji(&ws).unwrap();
        assert_eq!(std::fs::read_to_string(&ignore).unwrap(), "*\n!rules/\n");
    }

    /// 词法边界判据是安全域与权限链共用的 SSOT。判据纯词法、不分平台，因此 Windows
    /// 形态的路径（盘符、反斜杠、大小写差异）在这里就能被覆盖，不必等 Windows CI。
    #[test]
    fn lexical_boundary_judgement_is_cross_platform() {
        // 工作区内。
        assert!(!path_escapes_workspace("src/main.rs", "/ws"));
        assert!(!path_escapes_workspace("./src", "/ws"));
        assert!(!path_escapes_workspace("/ws/a.txt", "/ws"));
        assert!(!path_escapes_workspace("/ws", "/ws"));
        assert!(!path_escapes_workspace("/ws/", "/ws"));
        // Windows 形态：盘符、反斜杠、大小写差异都不算越界。
        assert!(!path_escapes_workspace(r"D:\ws\a.txt", r"D:\ws"));
        assert!(!path_escapes_workspace("d:/WS/A.txt", "D:/ws"));
        // 越界：`..` 逃逸、家目录、其它盘 / 其它绝对路径、前缀相近但不是子路径。
        assert!(path_escapes_workspace("../x", "/ws"));
        assert!(path_escapes_workspace(r"..\x", r"D:\ws"));
        assert!(path_escapes_workspace("~/x", "/ws"));
        assert!(path_escapes_workspace("/etc/hosts", "/ws"));
        assert!(path_escapes_workspace("C:/other/a.txt", "D:/ws"));
        assert!(path_escapes_workspace("/wsx/a", "/ws"));
        // 未知工作区不判越界：否则每条命令都会被误报。
        assert!(!path_escapes_workspace("/etc/hosts", ""));
        assert!(!path_escapes_workspace("", "/ws"));
    }

    /// 绝对路径里的 `..` 必须先折叠再比较——只做字符串前缀比较会漏报。
    #[test]
    fn absolute_parent_segments_cannot_smuggle_a_path_out() {
        assert!(path_escapes_workspace("/ws/../etc/passwd", "/ws"));
        assert!(path_escapes_workspace("/ws/sub/../../etc", "/ws"));
        assert!(!path_escapes_workspace("/ws/sub/../a.txt", "/ws"));
        assert!(path_escapes_workspace(r"D:\ws\..\other", r"D:\ws"));
    }

    #[test]
    fn resolve_relative_file() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = test_workspace(&tmp);
        std::fs::write(ws.join("a.txt"), "hi").unwrap();
        let p = resolve_in_workspace(&ws, "a.txt").unwrap();
        assert_eq!(p, ws.join("a.txt"));
    }

    #[test]
    fn resolve_nonexistent_target_under_existing_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = test_workspace(&tmp);
        let p = resolve_in_workspace(&ws, "new/dir/file.rs").unwrap();
        assert_eq!(p, ws.join("new/dir/file.rs"));
    }

    #[test]
    fn rejects_parent_dir_in_nonexistent_tail_and_absolute_escape() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().canonicalize().unwrap();
        assert!(matches!(
            resolve_in_workspace(&ws, "new/../../escape.txt"),
            Err(AgentError::PathEscape(_))
        ));
        let outside = std::env::temp_dir()
            .join("definitely-not-here-xyz")
            .join("file");
        assert!(matches!(
            resolve_in_workspace(&ws, &outside.to_string_lossy()),
            Err(AgentError::PathEscape(_))
        ));
        #[cfg(unix)]
        assert!(matches!(
            resolve_in_workspace(&ws, "/etc/passwd"),
            Err(AgentError::PathEscape(_))
        ));
    }

    #[test]
    fn workspace_root_accepts_verbatim_and_plain_forms() {
        let tmp = tempfile::tempdir().unwrap();
        let verbatim = tmp.path().canonicalize().unwrap();
        let plain = simplify_verbatim(verbatim.clone());
        std::fs::write(plain.join("a.txt"), "hi").unwrap();

        // 两种写法的 workspace 都要能解析出同一个文件。
        let from_verbatim = resolve_in_workspace(&verbatim, "a.txt").unwrap();
        let from_plain = resolve_in_workspace(&plain, "a.txt").unwrap();
        assert_eq!(from_verbatim, from_plain);
        assert_eq!(from_plain, plain.join("a.txt"));

        // validate_workspace_root 返回去前缀后的路径（Windows 上不带 `\\?\`）。
        let validated = validate_workspace_root(&plain.to_string_lossy()).unwrap();
        assert_eq!(validated, plain);
        #[cfg(windows)]
        assert!(!validated.to_string_lossy().starts_with(r"\\?\"));
    }

    #[test]
    fn relative_to_workspace_uses_forward_slashes() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = test_workspace(&tmp);
        std::fs::create_dir(ws.join("Sub")).unwrap();
        let abs = resolve_in_workspace(&ws, "Sub/f.txt").unwrap();
        assert_eq!(relative_to_workspace(&ws, &abs), "Sub/f.txt");
    }

    #[test]
    fn relative_to_workspace_tolerates_canonicalized_root() {
        let tmp = tempfile::tempdir().unwrap();
        let plain = test_workspace(&tmp);
        // Windows：带 `\\?\` 前缀，与 resolve_in_workspace 的返回值形态不同。
        let verbatim = tmp.path().canonicalize().unwrap();
        std::fs::write(plain.join("a.txt"), "hi").unwrap();
        let abs = resolve_in_workspace(&plain, "a.txt").unwrap();

        // 旧实现（裸 strip_prefix）在这里退化成绝对路径，污染 checkpoint 键与 UI。
        assert_eq!(relative_to_workspace(&verbatim, &abs), "a.txt");
        assert_eq!(
            relative_to_workspace(&verbatim, &verbatim.join("a.txt")),
            "a.txt"
        );
    }

    #[test]
    fn relative_to_workspace_keeps_outside_paths_absolute() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = test_workspace(&tmp);
        let outside = std::env::temp_dir().join("outside-file.txt");
        let got = relative_to_workspace(&ws, &outside);
        assert!(got.ends_with("outside-file.txt"), "{got}");
        assert!(!got.contains(".."), "不臆造相对段：{got}");
        assert!(
            got.starts_with('/') || got.chars().nth(1) == Some(':'),
            "{got}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn relative_to_workspace_is_case_insensitive_on_windows() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = test_workspace(&tmp);
        std::fs::create_dir(ws.join("Sub")).unwrap();
        let abs = resolve_in_workspace(&ws, "Sub\\f.txt").unwrap();
        let upper = PathBuf::from(ws.to_string_lossy().to_uppercase());
        assert_eq!(relative_to_workspace(&upper, &abs), "Sub/f.txt");
    }

    /// 组件级前缀比较：共享名字前缀的兄弟目录不算「位于其下」。
    #[cfg(windows)]
    #[test]
    fn sibling_dir_with_shared_name_prefix_is_not_within() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = test_workspace(&tmp);
        let sibling = PathBuf::from(format!("{}-sibling", ws.to_string_lossy()));
        assert!(!is_within(&sibling.join("x.txt"), &ws));
        assert!(is_within(&ws.join("x.txt"), &ws));
    }

    #[test]
    fn filesystem_root_is_not_a_workspace() {
        let root = if cfg!(windows) {
            std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into()) + "\\"
        } else {
            "/".to_string()
        };
        assert!(matches!(
            validate_workspace_root(&root),
            Err(AgentError::InvalidWorkspace(_))
        ));
    }

    #[cfg(windows)]
    #[test]
    fn windows_paths_compare_case_insensitively() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = validate_workspace_root(&tmp.path().to_string_lossy()).unwrap();
        std::fs::create_dir(ws.join("Sub")).unwrap();
        let upper = PathBuf::from(ws.to_string_lossy().to_uppercase());
        let p = resolve_in_workspace(&upper, "sub\\new.txt").unwrap();
        assert!(p.to_string_lossy().to_lowercase().ends_with("sub\\new.txt"));
        assert!(matches!(
            resolve_in_workspace(&ws, "..\\escape.txt"),
            Err(AgentError::PathEscape(_))
        ));
    }

    #[test]
    fn read_roots_allow_only_registered_extra_root() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = test_workspace(&tmp);
        let extra = tempfile::tempdir().unwrap();
        let extra_root = validate_workspace_root(&extra.path().to_string_lossy()).unwrap();
        let extra_file = extra_root.join("SKILL.md");
        std::fs::write(&extra_file, "from-extra").unwrap();

        // 附加根内：可按相对名读到
        let p = resolve_in_roots(&ws, std::slice::from_ref(&extra_root), "SKILL.md").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "from-extra");

        // 工作区优先：同名文件命中工作区那份
        std::fs::write(ws.join("SKILL.md"), "from-ws").unwrap();
        let p = resolve_in_roots(&ws, std::slice::from_ref(&extra_root), "SKILL.md").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "from-ws");

        // 附加根之外：照旧拒绝（读通道也只认登记过的根）
        let outside = tempfile::tempdir().unwrap();
        let outside_file = outside.path().join("nope.txt");
        std::fs::write(&outside_file, "x").unwrap();
        assert!(matches!(
            resolve_in_roots(
                &ws,
                std::slice::from_ref(&extra_root),
                &outside_file.to_string_lossy()
            ),
            Err(AgentError::PathEscape(_))
        ));
    }

    #[test]
    fn write_path_helpers_still_reject_extra_root() {
        // 写 / 编辑路径绝不放宽：resolve_in_workspace 对附加根内的路径依旧拒绝。
        let tmp = tempfile::tempdir().unwrap();
        let ws = test_workspace(&tmp);
        let extra = tempfile::tempdir().unwrap();
        let extra_root = validate_workspace_root(&extra.path().to_string_lossy()).unwrap();
        std::fs::write(extra_root.join("SKILL.md"), "x").unwrap();
        assert!(matches!(
            resolve_in_workspace(&ws, &extra_root.join("SKILL.md").to_string_lossy()),
            Err(AgentError::PathEscape(_))
        ));
    }

    #[test]
    fn declared_write_dir_is_writable_but_other_dirs_still_rejected() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = test_workspace(&tmp);
        let extra = tempfile::tempdir().unwrap();
        let extra_root = validate_workspace_root(&extra.path().to_string_lossy()).unwrap();

        // 裸字符串 / 只读条目：不进写根（内置的全局技能根除外，那是始终在的）
        register_reference_dirs(&ws, &[extra_root.to_string_lossy().to_string()]);
        assert!(!declared_write_roots(&ws).contains(&extra_root));
        assert!(matches!(
            resolve_write_path(&ws, &extra_root.join("a.txt").to_string_lossy()),
            Err(AgentError::PathEscape(_))
        ));

        // 切成读写：进入写根，新建文件能真正落盘
        std::fs::write(
            ws.join(".laji/reference-dirs.json"),
            serde_json::json!({
                "dirs": [{ "path": extra_root.to_string_lossy(), "mode": "write" }]
            })
            .to_string(),
        )
        .unwrap();
        assert!(declared_write_roots(&ws).contains(&extra_root));
        let target = extra_root.join("new.txt");
        let resolved = resolve_write_path(&ws, &target.to_string_lossy()).unwrap();
        std::fs::write(&resolved, "ok").unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "ok");

        // 没登记的另一个目录照旧拒绝（写根是白名单，不是「工作区外都行」）
        let outside = tempfile::tempdir().unwrap();
        assert!(matches!(
            resolve_write_path(&ws, &outside.path().join("x.txt").to_string_lossy()),
            Err(AgentError::PathEscape(_))
        ));
    }

    #[test]
    fn builtin_global_skills_dir_is_a_write_root() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = test_workspace(&tmp);
        // 把 data_dir 指到临时目录，避免依赖真实家目录的状态
        std::env::set_var("LAJI_DATA_DIR", tmp.path());
        let skills = data_dir().join("skills");
        assert!(declared_write_roots(&ws).contains(&skills));
        // 根目录由登记逻辑建好；技能子目录还不存在也能解析并落盘（新装场景）
        let target = skills.join("brand-new-skill").join("SKILL.md");
        let resolved = resolve_write_path(&ws, &target.to_string_lossy()).unwrap();
        std::fs::create_dir_all(resolved.parent().unwrap()).unwrap();
        std::fs::write(&resolved, "ok").unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "ok");
        std::env::remove_var("LAJI_DATA_DIR");
    }

    fn register_reference_dirs(ws: &Path, dirs: &[String]) {
        std::fs::create_dir_all(ws.join(".laji")).unwrap();
        std::fs::write(
            ws.join(".laji/reference-dirs.json"),
            serde_json::json!({ "dirs": dirs }).to_string(),
        )
        .unwrap();
    }

    #[test]
    fn mixed_read_and_write_dirs_split_by_mode() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = test_workspace(&tmp);
        let ro = tempfile::tempdir().unwrap();
        let rw = tempfile::tempdir().unwrap();
        let ro_root = validate_workspace_root(&ro.path().to_string_lossy()).unwrap();
        let rw_root = validate_workspace_root(&rw.path().to_string_lossy()).unwrap();
        std::fs::write(ro_root.join("a.md"), "ro").unwrap();
        std::fs::write(rw_root.join("b.md"), "rw").unwrap();
        std::fs::create_dir_all(ws.join(".laji")).unwrap();
        std::fs::write(
            ws.join(".laji/reference-dirs.json"),
            serde_json::json!({
                "dirs": [
                    { "path": ro_root.to_string_lossy(), "mode": "read" },
                    { "path": rw_root.to_string_lossy(), "mode": "write" }
                ]
            })
            .to_string(),
        )
        .unwrap();

        // 读通道：两份都在读根里，只读目录能读，读写目录自然也能读
        assert_eq!(declared_read_roots(&ws).len(), 2);
        assert_eq!(
            std::fs::read_to_string(
                resolve_read_path(&ws, &ro_root.join("a.md").to_string_lossy()).unwrap()
            )
            .unwrap(),
            "ro"
        );
        assert!(resolve_read_path(&ws, &rw_root.join("b.md").to_string_lossy()).is_ok());

        // 写通道：只留 writable 那一份（加上内置的全局技能根），只读目录写进去仍然被拒
        let write_roots = declared_write_roots(&ws);
        assert_eq!(write_roots.len(), 2);
        let rw_name = rw_root.file_name().unwrap().to_os_string();
        assert!(write_roots.iter().any(|p| p.file_name() == Some(rw_name.as_os_str())));
        assert!(matches!(
            resolve_write_path(&ws, &ro_root.join("c.md").to_string_lossy()),
            Err(AgentError::PathEscape(_))
        ));
        assert!(resolve_write_path(&ws, &rw_root.join("c.md").to_string_lossy()).is_ok());
    }

    #[test]
    fn declared_reference_dir_is_readable_but_never_writable() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = test_workspace(&tmp);
        let extra = tempfile::tempdir().unwrap();
        let extra_root = validate_workspace_root(&extra.path().to_string_lossy()).unwrap();
        let file = extra_root.join("token.md");
        std::fs::write(&file, "ref").unwrap();

        // 没登记之前读不到
        assert!(matches!(
            resolve_read_path(&ws, &file.to_string_lossy()),
            Err(AgentError::PathEscape(_))
        ));

        // 登记后：文件与目录本身都可读
        register_reference_dirs(&ws, &[extra_root.to_string_lossy().to_string()]);
        let p = resolve_read_path(&ws, &file.to_string_lossy()).unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "ref");
        assert!(resolve_read_path(&ws, &extra_root.to_string_lossy())
            .unwrap()
            .is_dir());

        // 写通道不跟着放宽
        assert!(matches!(
            resolve_in_workspace(&ws, &file.to_string_lossy()),
            Err(AgentError::PathEscape(_))
        ));
    }

    #[test]
    fn unusable_reference_dirs_are_ignored() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = test_workspace(&tmp);
        let inside = ws.join("src");
        std::fs::create_dir(&inside).unwrap();
        std::fs::write(inside.join("a.rs"), "x").unwrap();
        // 相对路径、不存在、工作区内部 —— 都不应成为附加根
        register_reference_dirs(
            &ws,
            &[
                "relative/dir".into(),
                ws.join("gone").to_string_lossy().into_owned(),
                inside.to_string_lossy().into_owned(),
            ],
        );
        assert!(declared_read_roots(&ws).is_empty());

        // 状态文件坏掉也只是没有声明，不影响工具本身
        std::fs::write(ws.join(".laji/reference-dirs.json"), "{oops").unwrap();
        assert!(declared_read_roots(&ws).is_empty());
    }
}
