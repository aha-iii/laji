//! Daemon 传输端点：daemon 与客户端（CLI / IDE 扩展）之间发现彼此的唯一契约。
//!
//! ## 端点文件
//!
//! daemon 绑定成功后把实际监听地址写入 `runtime_dir()/daemon.endpoint`（JSON，见
//! [`EndpointFile`]）；客户端只读这个文件，不猜测端口。文件在 daemon 退出时删除；
//! 文件存在但探测失败视为陈旧（上次异常退出），由下一个启动者 / 客户端清理。
//!
//! ## 传输与鉴权
//!
//! | 传输 | 平台 | 访问控制 |
//! |------|------|----------|
//! | Unix socket | Unix | 文件权限 0600；不需要 token |
//! | TCP 回环 | 全平台（Windows 默认） | 仅 `127.0.0.1` / `::1`；每次启动随机 32 字节 token，客户端在每个 RPC 的 `authorization: Bearer <token>` 携带 |
//! | 命名管道 | Windows | 管道默认 DACL：只有创建者 / Administrators / SYSTEM 有写权限 |
//!
//! TCP 不做 TLS：监听地址限定回环，token 文件受用户目录 ACL / 0600 保护且每次启动更换，
//! 本机其他用户既读不到 token 也无法冒充服务端（端口由文件告知，非固定）。
//!
//! 本模块只依赖 std / tokio-less 的同步 IO，daemon 与 CLI 共用。

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::config::{data_dir, runtime_dir, socket_path};
use crate::error::{AgentError, AgentResult};

/// 端点文件名；位于 [`runtime_dir`]（Unix：`$XDG_RUNTIME_DIR/laji`，否则 `data_dir()/run`）。
pub const ENDPOINT_FILE_NAME: &str = "daemon.endpoint";
/// 端点文件格式版本；字段不兼容时递增，旧客户端据此拒绝解析而不是误连。
pub const ENDPOINT_FILE_VERSION: u32 = 1;
/// TCP token 长度（字节）；hex 编码后 64 字符。
pub const TOKEN_BYTES: usize = 32;
/// gRPC metadata 键；值为 `Bearer <token>`。
pub const AUTHORIZATION_HEADER: &str = "authorization";
pub const BEARER_PREFIX: &str = "Bearer ";
/// 客户端覆盖 token 的环境变量（调试 / 测试用）；设为空串或 [`TOKEN_ENV_NONE`] 表示不携带 token。
pub const TOKEN_ENV: &str = "LAJI_TOKEN";
/// `LAJI_TOKEN` 的「不携带」哨兵：Windows 进程环境不能保存空值变量（赋空即删除），
/// 因此需要一个非法 token 值（token 是 64 位 hex，不会与 `none` 冲突）来表达同一含义。
pub const TOKEN_ENV_NONE: &str = "none";
/// 命名管道名前缀；完整名 `\\.\pipe\laji-<user-hash>`。
pub const PIPE_NAME_PREFIX: &str = r"\\.\pipe\laji-";

/// `[daemon].listen` 的合法值。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListenMode {
    /// Unix 平台 = `unix`，Windows = `tcp`。
    Auto,
    Unix,
    Tcp,
    Pipe,
}

impl ListenMode {
    pub fn parse(s: &str) -> AgentResult<Self> {
        match s.trim() {
            "auto" | "" => Ok(Self::Auto),
            "unix" => Ok(Self::Unix),
            "tcp" => Ok(Self::Tcp),
            "pipe" => Ok(Self::Pipe),
            other => Err(AgentError::Other(format!(
                "[daemon].listen must be auto|unix|tcp|pipe, got {other:?}"
            ))),
        }
    }

    /// 折算成当前平台可用的具体传输；平台不支持的组合是配置错误，不静默回退。
    pub fn resolve(self) -> AgentResult<Transport> {
        match (self, cfg!(windows)) {
            (Self::Auto, false) | (Self::Unix, false) => Ok(Transport::Unix),
            (Self::Auto, true) | (Self::Tcp, _) => Ok(Transport::Tcp),
            (Self::Pipe, true) => Ok(Transport::Pipe),
            (Self::Unix, true) => Err(AgentError::Other(
                "[daemon].listen = \"unix\" is not available on Windows; use auto, tcp or pipe"
                    .into(),
            )),
            (Self::Pipe, false) => Err(AgentError::Other(
                "[daemon].listen = \"pipe\" is only available on Windows; use auto, unix or tcp"
                    .into(),
            )),
        }
    }
}

/// daemon 实际采用的传输类型（已按平台折算）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transport {
    Unix,
    Tcp,
    Pipe,
}

/// daemon 监听端点。序列化形态即端点文件里的 `kind` + 地址字段。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Endpoint {
    #[serde(rename = "unix")]
    UnixSocket { path: PathBuf },
    #[serde(rename = "pipe")]
    NamedPipe { name: String },
    #[serde(rename = "tcp")]
    Tcp { addr: SocketAddr, token: String },
}

impl Endpoint {
    /// 当前平台在没有配置时的默认端点形态（地址占位：TCP 端口由 bind 决定）。
    pub fn default_for_platform() -> Transport {
        ListenMode::Auto
            .resolve()
            .expect("auto listen mode resolves on every platform")
    }

    pub fn kind(&self) -> &'static str {
        match self {
            Self::UnixSocket { .. } => "unix",
            Self::NamedPipe { .. } => "pipe",
            Self::Tcp { .. } => "tcp",
        }
    }

    /// 仅 TCP 端点携带 token。
    pub fn token(&self) -> Option<&str> {
        match self {
            Self::Tcp { token, .. } => Some(token.as_str()),
            _ => None,
        }
    }

    /// 可打印的地址（不含 token），用于日志 / `daemon status` / Ping 响应。
    pub fn display(&self) -> String {
        match self {
            Self::UnixSocket { path } => format!("unix:{}", path.display()),
            Self::NamedPipe { name } => format!("pipe:{name}"),
            Self::Tcp { addr, .. } => format!("tcp://{addr}"),
        }
    }

    /// 同步探测端点是否有活的监听者。用于 stale 判定：能连上即在线。
    ///
    /// 连接成功后立刻关闭，不发送任何字节；tonic 服务端会记录一次空连接，无副作用。
    pub fn probe(&self, timeout: Duration) -> bool {
        match self {
            Self::UnixSocket { path } => probe_unix(path),
            Self::Tcp { addr, .. } => std::net::TcpStream::connect_timeout(addr, timeout).is_ok(),
            Self::NamedPipe { name } => probe_pipe(name),
        }
    }
}

#[cfg(unix)]
fn probe_unix(path: &Path) -> bool {
    std::os::unix::net::UnixStream::connect(path).is_ok()
}

#[cfg(not(unix))]
fn probe_unix(_path: &Path) -> bool {
    false
}

#[cfg(windows)]
fn probe_pipe(name: &str) -> bool {
    // ERROR_PIPE_BUSY（231）：所有实例都在忙，说明服务端存在。
    const ERROR_PIPE_BUSY: i32 = 231;
    match std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(name)
    {
        Ok(_) => true,
        Err(e) => e.raw_os_error() == Some(ERROR_PIPE_BUSY),
    }
}

#[cfg(not(windows))]
fn probe_pipe(_name: &str) -> bool {
    false
}

/// 端点文件内容。`endpoint` 以 `kind` 内联展开，示例：
///
/// ```json
/// {"version":1,"kind":"tcp","addr":"127.0.0.1:53211","token":"<64 hex>",
///  "pid":4242,"daemon_version":"0.1.0","started_at_ms":1725000000000}
/// ```
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EndpointFile {
    pub version: u32,
    #[serde(flatten)]
    pub endpoint: Endpoint,
    /// daemon 进程 id；仅用于诊断与 stale 提示，存活判定以 `Endpoint::probe` 为准。
    pub pid: u32,
    pub daemon_version: String,
    /// Unix epoch 毫秒。
    pub started_at_ms: i64,
}

impl EndpointFile {
    pub fn new(endpoint: Endpoint, daemon_version: &str) -> Self {
        Self {
            version: ENDPOINT_FILE_VERSION,
            endpoint,
            pid: std::process::id(),
            daemon_version: daemon_version.to_string(),
            started_at_ms: now_ms(),
        }
    }

    /// 原子写入：先写同目录临时文件再 rename，客户端不会读到半截 JSON。
    /// Unix 上文件以 0600 创建（token 只有当前用户可读）；Windows 依赖目录 ACL
    /// （`%LOCALAPPDATA%` 默认仅当前用户可访问）。
    pub fn write(&self, path: &Path) -> std::io::Result<()> {
        let json = serde_json::to_vec_pretty(self)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        let tmp = path.with_extension(format!("endpoint.{}.tmp", self.pid));
        {
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create(true).truncate(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut f = opts.open(&tmp)?;
            std::io::Write::write_all(&mut f, &json)?;
            f.sync_all()?;
        }
        if let Err(e) = std::fs::rename(&tmp, path) {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
        Ok(())
    }

    /// 读取并校验版本。`NotFound` 原样返回（调用方据此区分「未运行」与「损坏」）；
    /// JSON 非法或版本不匹配 → `InvalidData`。
    pub fn read(path: &Path) -> std::io::Result<Self> {
        let text = std::fs::read_to_string(path)?;
        let parsed: Self = serde_json::from_str(&text).map_err(|e| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("malformed endpoint file {}: {e}", path.display()),
            )
        })?;
        if parsed.version != ENDPOINT_FILE_VERSION {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!(
                    "endpoint file {} has version {}, expected {}",
                    path.display(),
                    parsed.version,
                    ENDPOINT_FILE_VERSION
                ),
            ));
        }
        Ok(parsed)
    }
}

/// `runtime_dir()/daemon.endpoint`。
pub fn endpoint_file_path() -> PathBuf {
    runtime_dir().join(ENDPOINT_FILE_NAME)
}

/// 删除端点文件；不存在不算错误。
pub fn remove_endpoint_file(path: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

/// 旧版（无端点文件）daemon 的 Unix socket 端点；Unix 上端点文件缺失时的回退。
pub fn legacy_unix_endpoint() -> Option<Endpoint> {
    if cfg!(unix) {
        let path = socket_path();
        path.exists().then_some(Endpoint::UnixSocket { path })
    } else {
        None
    }
}

/// 生成 hex 编码的随机 token（[`TOKEN_BYTES`] 字节，OS CSPRNG）。
pub fn generate_token() -> std::io::Result<String> {
    let mut buf = [0u8; TOKEN_BYTES];
    getrandom::getrandom(&mut buf).map_err(|e| std::io::Error::other(e.to_string()))?;
    Ok(hex_encode(&buf))
}

/// 校验 `authorization` metadata 值是否为期望 token（常数时间比较，避免按前缀试探）。
pub fn bearer_matches(header: Option<&str>, expected: &str) -> bool {
    let Some(value) = header else {
        return false;
    };
    let Some(presented) = value.strip_prefix(BEARER_PREFIX) else {
        return false;
    };
    constant_time_eq(presented.as_bytes(), expected.as_bytes())
}

/// TCP 只允许回环地址；其它地址会把无 TLS 的 token 暴露到网络。
pub fn validate_loopback(addr: &SocketAddr) -> AgentResult<()> {
    let ok = match addr.ip() {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_loopback(),
    };
    if ok {
        Ok(())
    } else {
        Err(AgentError::Other(format!(
            "[daemon].tcp_bind must be a loopback address (127.0.0.1 / ::1), got {addr}"
        )))
    }
}

/// 默认命名管道名：按数据目录 + 用户名哈希，同一用户 / 同一数据目录得到稳定名字，
/// 不同用户或不同 `LAJI_DATA_DIR` 不会互相抢占。客户端从端点文件读取实际名字，
/// 不依赖此函数在两端一致。
pub fn default_pipe_name() -> String {
    let mut h = DefaultHasher::new();
    data_dir().hash(&mut h);
    std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_default()
        .hash(&mut h);
    format!("{PIPE_NAME_PREFIX}{:016x}", h.finish())
}

/// 进程是否存活；仅用于诊断输出（`daemon status`），不作为在线判定。
#[cfg(unix)]
pub fn pid_alive(pid: u32) -> bool {
    // kill(pid, 0)：不发信号只做存在性检查；EPERM 也表示进程存在。
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    rc == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(windows)]
pub fn pid_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        // windows-sys 0.52 的 HANDLE 是 isize；OpenProcess 失败返回 NULL（0）。
        if handle == 0 {
            return false;
        }
        let mut code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut code) != 0;
        CloseHandle(handle);
        ok && code == STILL_ACTIVE as u32
    }
}

#[cfg(not(any(unix, windows)))]
pub fn pid_alive(_pid: u32) -> bool {
    true
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b) {
        diff |= x ^ y;
    }
    diff == 0
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0x0f) as usize] as char);
    }
    s
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listen_mode_parses_and_resolves_per_platform() {
        assert_eq!(ListenMode::parse("auto").unwrap(), ListenMode::Auto);
        assert_eq!(ListenMode::parse("").unwrap(), ListenMode::Auto);
        assert_eq!(ListenMode::parse(" tcp ").unwrap(), ListenMode::Tcp);
        assert!(ListenMode::parse("udp").is_err());
        assert_eq!(ListenMode::Tcp.resolve().unwrap(), Transport::Tcp);
        if cfg!(windows) {
            assert_eq!(ListenMode::Auto.resolve().unwrap(), Transport::Tcp);
            assert_eq!(ListenMode::Pipe.resolve().unwrap(), Transport::Pipe);
            assert!(ListenMode::Unix.resolve().is_err());
        } else {
            assert_eq!(ListenMode::Auto.resolve().unwrap(), Transport::Unix);
            assert_eq!(ListenMode::Unix.resolve().unwrap(), Transport::Unix);
            assert!(ListenMode::Pipe.resolve().is_err());
        }
        assert_eq!(
            Endpoint::default_for_platform(),
            ListenMode::Auto.resolve().unwrap()
        );
    }

    #[test]
    fn endpoint_file_round_trips_and_hides_token_in_display() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join(ENDPOINT_FILE_NAME);
        let token = generate_token().unwrap();
        assert_eq!(token.len(), TOKEN_BYTES * 2);
        let ep = Endpoint::Tcp {
            addr: "127.0.0.1:43210".parse().unwrap(),
            token: token.clone(),
        };
        let file = EndpointFile::new(ep.clone(), "0.1.0");
        file.write(&path).unwrap();

        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("\"kind\": \"tcp\""));
        assert!(text.contains(&token));

        let back = EndpointFile::read(&path).unwrap();
        assert_eq!(back, file);
        assert_eq!(back.endpoint.token(), Some(token.as_str()));
        assert_eq!(back.endpoint.display(), "tcp://127.0.0.1:43210");
        assert!(!back.endpoint.display().contains(&token));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        remove_endpoint_file(&path).unwrap();
        remove_endpoint_file(&path).unwrap();
        assert_eq!(
            EndpointFile::read(&path).unwrap_err().kind(),
            std::io::ErrorKind::NotFound
        );
    }

    #[test]
    fn endpoint_file_rejects_malformed_and_wrong_version() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join(ENDPOINT_FILE_NAME);
        std::fs::write(&path, "{not json").unwrap();
        assert_eq!(
            EndpointFile::read(&path).unwrap_err().kind(),
            std::io::ErrorKind::InvalidData
        );
        std::fs::write(
            &path,
            r#"{"version":99,"kind":"unix","path":"/x","pid":1,"daemon_version":"0","started_at_ms":0}"#,
        )
        .unwrap();
        assert_eq!(
            EndpointFile::read(&path).unwrap_err().kind(),
            std::io::ErrorKind::InvalidData
        );
    }

    #[test]
    fn unix_and_pipe_endpoints_serialize_with_kind_tag() {
        let ep = Endpoint::UnixSocket {
            path: PathBuf::from("/run/u/laji/daemon.sock"),
        };
        let json = serde_json::to_string(&ep).unwrap();
        assert!(json.contains("\"kind\":\"unix\""));
        assert!(!json.contains("token"));
        assert_eq!(ep.token(), None);
        assert_eq!(ep.kind(), "unix");

        let pipe = Endpoint::NamedPipe {
            name: default_pipe_name(),
        };
        assert!(pipe.display().starts_with("pipe:"));
        assert!(default_pipe_name().starts_with(PIPE_NAME_PREFIX));
        assert_eq!(default_pipe_name(), default_pipe_name());
    }

    #[test]
    fn bearer_matching_is_exact() {
        let token = "abc123";
        assert!(bearer_matches(Some("Bearer abc123"), token));
        assert!(!bearer_matches(Some("Bearer abc12"), token));
        assert!(!bearer_matches(Some("Bearer abc1234"), token));
        assert!(!bearer_matches(Some("abc123"), token));
        assert!(!bearer_matches(Some("bearer abc123"), token));
        assert!(!bearer_matches(None, token));
    }

    #[test]
    fn loopback_validation() {
        assert!(validate_loopback(&"127.0.0.1:0".parse().unwrap()).is_ok());
        assert!(validate_loopback(&"[::1]:0".parse().unwrap()).is_ok());
        assert!(validate_loopback(&"0.0.0.0:0".parse().unwrap()).is_err());
        assert!(validate_loopback(&"10.0.0.1:5000".parse().unwrap()).is_err());
    }

    #[test]
    fn probe_reports_live_tcp_listener_and_dead_port() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let live = Endpoint::Tcp {
            addr,
            token: String::new(),
        };
        assert!(live.probe(Duration::from_millis(500)));
        drop(listener);
        assert!(!live.probe(Duration::from_millis(500)));
        assert!(pid_alive(std::process::id()));
    }
}
