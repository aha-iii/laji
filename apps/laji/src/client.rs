//! gRPC 客户端：通过端点文件发现 daemon，按传输类型建立 channel。
//!
//! | 端点 | 连接方式 | 鉴权 |
//! |------|----------|------|
//! | `unix` | `UnixStream` connector | 无（socket 0600） |
//! | `tcp` | `http://127.0.0.1:<port>` | 每个请求注入 `authorization: Bearer <token>` |
//! | `pipe` | `ClientOptions::open` connector（仅 Windows） | 无（管道 DACL） |
//!
//! Unix 上端点文件缺失时回退到旧版 `daemon.sock` 路径，兼容未写端点文件的旧 daemon。

use std::path::PathBuf;
use std::time::Duration;

use hyper_util::rt::TokioIo;
use laji_core::transport::{AUTHORIZATION_HEADER, BEARER_PREFIX, TOKEN_ENV, TOKEN_ENV_NONE};
use laji_core::{
    endpoint_file_path, legacy_unix_endpoint, load_config_file, remove_endpoint_file, Endpoint,
    EndpointFile,
};
use laji_protocol::{AgentDaemonClient, AgentSessionClient};
use tonic::metadata::MetadataValue;
use tonic::service::interceptor::InterceptedService;
use tonic::service::Interceptor;
use tonic::transport::{Channel, Uri};
use tonic::{Request, Status};
use tower::service_fn;

/// 所有 RPC 走的 channel 类型：Channel + Bearer 注入（Unix / pipe 端点时不加 header）。
pub type RpcChannel = InterceptedService<Channel, BearerAuth>;

/// stale 探测的连接超时；本机回环正常在毫秒级完成。
pub(crate) const PROBE_TIMEOUT: Duration = Duration::from_millis(1_000);
/// 拉起 daemon 后轮询端点文件的间隔。
const SPAWN_POLL: Duration = Duration::from_millis(50);

/// 客户端拦截器：有 token 时给每个请求加 `authorization: Bearer <token>`。
#[derive(Clone)]
pub struct BearerAuth {
    header: Option<MetadataValue<tonic::metadata::Ascii>>,
}

impl BearerAuth {
    fn for_endpoint(endpoint: &Endpoint) -> Result<Self, Box<dyn std::error::Error>> {
        // LAJI_TOKEN 覆盖端点文件里的 token（测试鉴权路径 / 手工调试）；
        // 空串或 `none` = 不携带（Windows 无法设置空值环境变量，故需要哨兵）。
        let token = match std::env::var(TOKEN_ENV) {
            Ok(v) => Some(v),
            Err(_) => endpoint.token().map(str::to_string),
        };
        let header = match token {
            Some(t) if !t.is_empty() && t != TOKEN_ENV_NONE => Some(
                MetadataValue::try_from(format!("{BEARER_PREFIX}{t}"))
                    .map_err(|e| format!("token is not a valid header value: {e}"))?,
            ),
            _ => None,
        };
        Ok(Self { header })
    }
}

impl Interceptor for BearerAuth {
    fn call(&mut self, mut req: Request<()>) -> Result<Request<()>, Status> {
        if let Some(h) = &self.header {
            req.metadata_mut().insert(AUTHORIZATION_HEADER, h.clone());
        }
        Ok(req)
    }
}

pub async fn daemon_client() -> Result<AgentDaemonClient<RpcChannel>, Box<dyn std::error::Error>> {
    let (channel, auth) = connect_channel().await?;
    Ok(AgentDaemonClient::with_interceptor(channel, auth))
}

pub async fn session_client() -> Result<AgentSessionClient<RpcChannel>, Box<dyn std::error::Error>>
{
    let (channel, auth) = connect_channel().await?;
    Ok(AgentSessionClient::with_interceptor(channel, auth))
}

/// 已发现的 daemon 端点及其来源。
pub struct Discovered {
    pub endpoint: Endpoint,
    /// 端点文件内容；旧版 socket 回退时为 None。
    pub file: Option<EndpointFile>,
}

/// 读端点文件；Unix 上缺失时回退旧版 socket。文件损坏视为 stale（返回 Err 让调用方决定清理）。
pub fn discover() -> Result<Option<Discovered>, Box<dyn std::error::Error>> {
    let path = endpoint_file_path();
    match EndpointFile::read(&path) {
        Ok(file) => Ok(Some(Discovered {
            endpoint: file.endpoint.clone(),
            file: Some(file),
        })),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Ok(legacy_unix_endpoint().map(|endpoint| Discovered {
                endpoint,
                file: None,
            }))
        }
        Err(e) => Err(format!("{e}; run `laji daemon stop` to clean up").into()),
    }
}

async fn connect_channel() -> Result<(Channel, BearerAuth), Box<dyn std::error::Error>> {
    let endpoint = if crate::in_process::prefer_external_daemon() {
        let Some(found) = discover()? else {
            return Err(format!(
                "daemon endpoint file not found at {} — run `laji daemon start` or omit --daemon for in-process",
                endpoint_file_path().display()
            )
            .into());
        };
        found.endpoint
    } else {
        crate::in_process::ensure_embedded_endpoint().await?
    };
    let auth = BearerAuth::for_endpoint(&endpoint)?;
    let channel = connect_endpoint(&endpoint).await?;
    Ok((channel, auth))
}

/// 按端点类型建立 tonic Channel。URI 中的 host 只是 HTTP/2 `:authority` 占位，不参与寻址。
async fn connect_endpoint(endpoint: &Endpoint) -> Result<Channel, Box<dyn std::error::Error>> {
    match endpoint {
        Endpoint::Tcp { addr, .. } => Ok(tonic::transport::Endpoint::try_from(format!(
            "http://{addr}"
        ))?
        .connect()
        .await?),
        Endpoint::UnixSocket { path } => connect_unix(path.clone()).await,
        Endpoint::NamedPipe { name } => connect_pipe(name.clone()).await,
    }
}

#[cfg(unix)]
async fn connect_unix(path: PathBuf) -> Result<Channel, Box<dyn std::error::Error>> {
    tonic::transport::Endpoint::try_from("http://[::]:50051")?
        .connect_with_connector(service_fn(move |_: Uri| {
            let path = path.clone();
            async move {
                let stream = tokio::net::UnixStream::connect(path).await?;
                Ok::<_, std::io::Error>(TokioIo::new(stream))
            }
        }))
        .await
        .map_err(Into::into)
}

#[cfg(not(unix))]
async fn connect_unix(path: PathBuf) -> Result<Channel, Box<dyn std::error::Error>> {
    Err(format!(
        "endpoint {} is a unix socket, which this platform cannot connect to",
        path.display()
    )
    .into())
}

#[cfg(windows)]
async fn connect_pipe(name: String) -> Result<Channel, Box<dyn std::error::Error>> {
    use tokio::net::windows::named_pipe::ClientOptions;
    // ERROR_PIPE_BUSY（231）：服务端正在创建下一个实例；短暂等待后重试。
    const ERROR_PIPE_BUSY: i32 = 231;
    const BUSY_RETRY: Duration = Duration::from_millis(20);
    const BUSY_ATTEMPTS: usize = 50;
    tonic::transport::Endpoint::try_from("http://[::]:50051")?
        .connect_with_connector(service_fn(move |_: Uri| {
            let name = name.clone();
            async move {
                let mut attempts = 0;
                loop {
                    match ClientOptions::new().open(&name) {
                        Ok(client) => return Ok::<_, std::io::Error>(TokioIo::new(client)),
                        Err(e)
                            if e.raw_os_error() == Some(ERROR_PIPE_BUSY)
                                && attempts < BUSY_ATTEMPTS =>
                        {
                            attempts += 1;
                            tokio::time::sleep(BUSY_RETRY).await;
                        }
                        Err(e) => return Err(e),
                    }
                }
            }
        }))
        .await
        .map_err(Into::into)
}

#[cfg(not(windows))]
async fn connect_pipe(name: String) -> Result<Channel, Box<dyn std::error::Error>> {
    Err(
        format!("endpoint {name} is a Windows named pipe, which this platform cannot connect to")
            .into(),
    )
}

/// 确保引擎可用。默认进程内 Host；`--daemon` / `LAJI_USE_DAEMON=1` 时走外部 `laji serve`。
/// `spawn == true`（`daemon start` / `--spawn-daemon`）始终拉起外部 `laji serve`，供 Desktop / Code 附着。
pub fn ensure_daemon(spawn: bool) -> Result<(), Box<dyn std::error::Error>> {
    if spawn || crate::in_process::prefer_external_daemon() {
        return ensure_external_daemon(spawn);
    }
    // Embedded host starts lazily on first connect (async).
    Ok(())
}

pub fn ensure_external_daemon(spawn: bool) -> Result<(), Box<dyn std::error::Error>> {
    match discover() {
        Ok(Some(found)) => {
            if found.endpoint.probe(PROBE_TIMEOUT) {
                return Ok(());
            }
            if !spawn {
                return Err(format!(
                    "stale daemon endpoint {} (no listener{}); run `laji daemon stop` to clean up",
                    found.endpoint.display(),
                    found
                        .file
                        .as_ref()
                        .map(|f| format!(
                            ", pid {} {}",
                            f.pid,
                            if laji_core::transport::pid_alive(f.pid) {
                                "alive"
                            } else {
                                "gone"
                            }
                        ))
                        .unwrap_or_default()
                )
                .into());
            }
            remove_stale(&found)?;
        }
        Ok(None) => {}
        Err(e) => {
            if !spawn {
                return Err(e);
            }
            remove_endpoint_file(&endpoint_file_path())?;
        }
    }
    if !spawn {
        return Err("daemon not running; pass --spawn-daemon or run `laji daemon start`".into());
    }
    spawn_daemon()?;
    let wait = load_config_file()
        .map(|c| c.daemon.spawn_timeout())
        .unwrap_or_else(|_| Duration::from_millis(laji_core::config::DEFAULT_SPAWN_TIMEOUT_MS));
    let deadline = std::time::Instant::now() + wait;
    while std::time::Instant::now() < deadline {
        std::thread::sleep(SPAWN_POLL);
        if let Ok(Some(found)) = discover() {
            if found.endpoint.probe(PROBE_TIMEOUT) {
                return Ok(());
            }
        }
    }
    Err(format!(
        "timed out after {}ms waiting for daemon endpoint at {}",
        wait.as_millis(),
        endpoint_file_path().display()
    )
    .into())
}

/// 删除陈旧端点文件及其指向的 Unix socket。
pub fn remove_stale(found: &Discovered) -> Result<(), Box<dyn std::error::Error>> {
    remove_endpoint_file(&endpoint_file_path())?;
    if let Endpoint::UnixSocket { path } = &found.endpoint {
        match std::fs::remove_file(path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

/// 后台拉起本进程的 `serve`（进程内 laji-host；无独立 lajid 二进制）。
fn spawn_daemon() -> Result<(), Box<dyn std::error::Error>> {
    let exe = std::env::current_exe()?;
    if !exe.exists() {
        return Err(format!("laji binary not found at {}", exe.display()).into());
    }
    let mut cmd = std::process::Command::new(&exe);
    cmd.arg("serve")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW：后台 serve 不弹控制台，也不与当前终端共享控制台。
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
        make_std_handles_non_inheritable();
    }
    cmd.spawn()?;
    Ok(())
}

/// Win32 `CreateProcess` 以 `bInheritHandles = TRUE` 创建子进程：父进程所有可继承句柄都会进入
/// 子进程，包括调用方 shell 交给 CLI 的 stdout / stderr 管道。serve 常驻不退出，管道写端就永远
/// 不关闭，`laji daemon start | ...` 与 IDE 的 spawn-and-wait 会一直等 EOF。
/// 这里把 CLI 自己的三个标准句柄标为不可继承（子进程标准句柄由 `Stdio::null()` 单独提供）。
#[cfg(windows)]
fn make_std_handles_non_inheritable() {
    use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };
    for which in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        unsafe {
            let h = GetStdHandle(which);
            if h != 0 && h != windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
                SetHandleInformation(h, HANDLE_FLAG_INHERIT, 0);
            }
        }
    }
}

pub fn default_workspace() -> PathBuf {
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}
