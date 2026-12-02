//! Daemon 进程生命周期：传输绑定、单实例保护、端点 / pid 文件、鉴权拦截、退出清理。
//!
//! 不变量：
//! - 同一数据目录同时只允许一个存活 daemon（以「端点可连接」判定，不以文件存在判定）；
//! - 进程退出（正常 / 信号）后端点文件、Unix socket 与 pid 文件必须被移除，否则客户端会误判在线；
//! - 非 Unix socket 传输（TCP）的每个 RPC 都必须携带正确 token，缺失或错误一律 `UNAUTHENTICATED`。

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use laji_core::transport::{bearer_matches, generate_token, AUTHORIZATION_HEADER};
use laji_core::{pid_path, remove_endpoint_file, Endpoint, EndpointFile, Transport};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpListener;
use tokio_stream::{Stream, StreamExt};
use tonic::service::Interceptor;
use tonic::transport::server::Connected;
use tonic::{Request, Status};
use tracing::{info, warn};

#[cfg(windows)]
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
#[cfg(unix)]
use tokio::net::UnixListener;

/// stale 探测的连接超时；本机回环 / 本地 socket 正常在毫秒级完成。
const PROBE_TIMEOUT: Duration = Duration::from_millis(1_000);

/// 启动前检查：端点文件（或旧版 Unix socket `legacy_socket`）已存在时探测是否有活 daemon。
///
/// - 能连上 → 另一个实例在跑，拒绝启动（`AddrInUse`）；
/// - 连不上 / 文件损坏 → 上次异常退出遗留，删除后继续。
pub async fn claim_endpoint(
    endpoint_file: &Path,
    legacy_socket: Option<&Path>,
) -> std::io::Result<()> {
    match EndpointFile::read(endpoint_file) {
        Ok(existing) => {
            let ep = existing.endpoint.clone();
            let alive = tokio::task::spawn_blocking(move || ep.probe(PROBE_TIMEOUT)).await?;
            if alive {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::AddrInUse,
                    format!(
                        "another lajid (pid {}) is listening on {}",
                        existing.pid,
                        existing.endpoint.display()
                    ),
                ));
            }
            warn!(
                endpoint = %existing.endpoint.display(),
                pid = existing.pid,
                pid_alive = laji_core::transport::pid_alive(existing.pid),
                "removing stale endpoint file"
            );
            remove_endpoint_file(endpoint_file)?;
            if let Endpoint::UnixSocket { path } = &existing.endpoint {
                remove_if_exists(path)?;
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) if e.kind() == std::io::ErrorKind::InvalidData => {
            warn!(path = %endpoint_file.display(), error = %e, "removing malformed endpoint file");
            remove_endpoint_file(endpoint_file)?;
        }
        Err(e) => return Err(e),
    }
    // 旧版 daemon（无端点文件）只留下 socket；同样以能否连上判定。
    if let Some(sock) = legacy_socket {
        if sock.exists() {
            let probe = Endpoint::UnixSocket {
                path: sock.to_path_buf(),
            };
            if probe.probe(PROBE_TIMEOUT) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::AddrInUse,
                    format!("another lajid is listening on {}", sock.display()),
                ));
            }
            warn!(path = %sock.display(), "removing stale socket");
            std::fs::remove_file(sock)?;
        }
    }
    Ok(())
}

/// 已绑定的监听器 + 对外公布的端点。
pub struct BoundListener {
    pub endpoint: Endpoint,
    incoming: Pin<Box<dyn Stream<Item = std::io::Result<Conn>> + Send>>,
}

impl BoundListener {
    /// 交给 `Server::serve_with_incoming_shutdown` 的连接流。
    pub fn into_incoming(self) -> Pin<Box<dyn Stream<Item = std::io::Result<Conn>> + Send>> {
        self.incoming
    }
}

/// 按传输绑定。TCP 只接受回环地址（由 `DaemonSection::tcp_bind_addr` 校验）；
/// Unix socket 绑定后 chmod 0600；命名管道以 `first_pipe_instance` 抢占名字（第二个实例会失败）。
pub async fn bind(transport: Transport, tcp_bind: SocketAddr) -> std::io::Result<BoundListener> {
    match transport {
        Transport::Unix => bind_unix().await,
        Transport::Tcp => {
            let listener = TcpListener::bind(tcp_bind).await?;
            let addr = listener.local_addr()?;
            let token = generate_token()?;
            let incoming =
                tokio_stream::wrappers::TcpListenerStream::new(listener).map(|r| r.map(Conn::Tcp));
            Ok(BoundListener {
                endpoint: Endpoint::Tcp { addr, token },
                incoming: Box::pin(incoming),
            })
        }
        Transport::Pipe => bind_pipe().await,
    }
}

#[cfg(unix)]
async fn bind_unix() -> std::io::Result<BoundListener> {
    use std::os::unix::fs::PermissionsExt;
    let path = laji_core::socket_path();
    let listener = UnixListener::bind(&path)?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    let incoming =
        tokio_stream::wrappers::UnixListenerStream::new(listener).map(|r| r.map(Conn::Unix));
    Ok(BoundListener {
        endpoint: Endpoint::UnixSocket { path },
        incoming: Box::pin(incoming),
    })
}

#[cfg(not(unix))]
async fn bind_unix() -> std::io::Result<BoundListener> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "unix socket transport is not available on this platform",
    ))
}

/// 命名管道：每接受一个客户端就创建下一个实例，与 Win32 `ConnectNamedPipe` 循环等价。
/// accept 循环在独立任务里跑，通过 mpsc 交给 tonic；serve 结束后 receiver 被 drop，
/// 循环在下一次 send 失败时退出。
#[cfg(windows)]
async fn bind_pipe() -> std::io::Result<BoundListener> {
    let name = laji_core::transport::default_pipe_name();
    // first_pipe_instance：名字已被占用时直接失败，而不是静默成为第二个实例。
    let first = ServerOptions::new()
        .first_pipe_instance(true)
        .create(&name)?;
    let (tx, rx) = tokio::sync::mpsc::channel::<std::io::Result<Conn>>(PIPE_ACCEPT_BACKLOG);
    let loop_name = name.clone();
    tokio::spawn(async move {
        let mut server = first;
        loop {
            if let Err(e) = server.connect().await {
                if tx.send(Err(e)).await.is_err() {
                    return;
                }
                continue;
            }
            let next = ServerOptions::new().create(&loop_name);
            if tx.send(Ok(Conn::Pipe(server))).await.is_err() {
                return;
            }
            server = match next {
                Ok(s) => s,
                Err(e) => {
                    // 创建下一个实例失败：把错误交给 tonic 记录，随后重试创建。
                    let _ = tx.send(Err(e)).await;
                    match ServerOptions::new().create(&loop_name) {
                        Ok(s) => s,
                        Err(_) => return,
                    }
                }
            };
        }
    });
    Ok(BoundListener {
        endpoint: Endpoint::NamedPipe { name },
        incoming: Box::pin(tokio_stream::wrappers::ReceiverStream::new(rx)),
    })
}

/// 管道 accept 循环与 tonic 之间的缓冲连接数；超过即让 accept 等待，不丢连接。
#[cfg(windows)]
const PIPE_ACCEPT_BACKLOG: usize = 16;

#[cfg(not(windows))]
async fn bind_pipe() -> std::io::Result<BoundListener> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "named pipe transport is only available on Windows",
    ))
}

/// 三种传输的连接统一类型，使 `serve_with_incoming` 只有一条代码路径。
pub enum Conn {
    #[cfg(unix)]
    Unix(tokio::net::UnixStream),
    Tcp(tokio::net::TcpStream),
    #[cfg(windows)]
    Pipe(NamedPipeServer),
}

impl Connected for Conn {
    /// 不向 handler 暴露对端信息：鉴权只看 token，不按地址区分。
    type ConnectInfo = ();
    fn connect_info(&self) -> Self::ConnectInfo {}
}

impl AsyncRead for Conn {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            #[cfg(unix)]
            Conn::Unix(s) => Pin::new(s).poll_read(cx, buf),
            Conn::Tcp(s) => Pin::new(s).poll_read(cx, buf),
            #[cfg(windows)]
            Conn::Pipe(s) => Pin::new(s).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for Conn {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        match self.get_mut() {
            #[cfg(unix)]
            Conn::Unix(s) => Pin::new(s).poll_write(cx, buf),
            Conn::Tcp(s) => Pin::new(s).poll_write(cx, buf),
            #[cfg(windows)]
            Conn::Pipe(s) => Pin::new(s).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            #[cfg(unix)]
            Conn::Unix(s) => Pin::new(s).poll_flush(cx),
            Conn::Tcp(s) => Pin::new(s).poll_flush(cx),
            #[cfg(windows)]
            Conn::Pipe(s) => Pin::new(s).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            #[cfg(unix)]
            Conn::Unix(s) => Pin::new(s).poll_shutdown(cx),
            Conn::Tcp(s) => Pin::new(s).poll_shutdown(cx),
            #[cfg(windows)]
            Conn::Pipe(s) => Pin::new(s).poll_shutdown(cx),
        }
    }
}

/// gRPC 鉴权拦截器：`expected = None`（Unix socket / 命名管道，由文件系统 ACL 控制）放行；
/// 否则要求 metadata `authorization: Bearer <token>` 精确匹配。
#[derive(Clone)]
pub struct AuthInterceptor {
    expected: Option<Arc<str>>,
}

impl AuthInterceptor {
    pub fn for_endpoint(endpoint: &Endpoint) -> Self {
        Self {
            expected: endpoint.token().map(Arc::from),
        }
    }
}

impl Interceptor for AuthInterceptor {
    fn call(&mut self, req: Request<()>) -> Result<Request<()>, Status> {
        let Some(expected) = &self.expected else {
            return Ok(req);
        };
        let presented = req
            .metadata()
            .get(AUTHORIZATION_HEADER)
            .and_then(|v| v.to_str().ok());
        if bearer_matches(presented, expected) {
            Ok(req)
        } else if presented.is_none() {
            Err(Status::unauthenticated(
                "missing authorization token; read it from the daemon endpoint file",
            ))
        } else {
            Err(Status::unauthenticated("invalid authorization token"))
        }
    }
}

/// 写入当前 pid；仅用于 `daemon status` 展示与人工排障，不作为存活判定依据。
pub fn write_pid_file() -> std::io::Result<PathBuf> {
    let p = pid_path();
    std::fs::write(&p, std::process::id().to_string())?;
    Ok(p)
}

/// 退出清理：端点文件、Unix socket（若有）、pid 文件；忽略「文件已不存在」，其它错误记日志。
pub fn cleanup(endpoint: &Endpoint, endpoint_file: &Path, pid: &Path) {
    let mut files: Vec<&Path> = vec![endpoint_file, pid];
    if let Endpoint::UnixSocket { path } = endpoint {
        files.push(path);
    }
    for p in files {
        if let Err(e) = remove_if_exists(p) {
            warn!(path = %p.display(), error = %e, "cleanup failed");
        }
    }
    info!("lajid exited");
}

fn remove_if_exists(p: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(p) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

/// 等待任一退出条件：进程信号 / `Shutdown` RPC。
///
/// Unix：SIGINT / SIGTERM；Windows：Ctrl+C / Ctrl+Break / 控制台关闭（CTRL_CLOSE_EVENT）。
pub async fn wait_for_shutdown(rpc: Arc<tokio::sync::Notify>) {
    #[cfg(unix)]
    {
        let ctrl_c = tokio::signal::ctrl_c();
        let mut term =
            match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
                Ok(s) => s,
                Err(e) => {
                    warn!(error = %e, "cannot install SIGTERM handler; relying on ctrl_c/RPC");
                    tokio::select! {
                        _ = ctrl_c => info!("SIGINT received"),
                        _ = rpc.notified() => info!("shutdown RPC received"),
                    }
                    return;
                }
            };
        tokio::select! {
            _ = ctrl_c => info!("SIGINT received"),
            _ = term.recv() => info!("SIGTERM received"),
            _ = rpc.notified() => info!("shutdown RPC received"),
        }
    }
    #[cfg(windows)]
    {
        use tokio::signal::windows::{ctrl_break, ctrl_c, ctrl_close};
        let (mut c, mut brk, mut close) = match (ctrl_c(), ctrl_break(), ctrl_close()) {
            (Ok(c), Ok(b), Ok(x)) => (c, b, x),
            (c, b, x) => {
                let err = [c.err(), b.err(), x.err()]
                    .into_iter()
                    .flatten()
                    .map(|e| e.to_string())
                    .collect::<Vec<_>>()
                    .join("; ");
                warn!(error = %err, "cannot install console control handlers; relying on RPC");
                rpc.notified().await;
                info!("shutdown RPC received");
                return;
            }
        };
        tokio::select! {
            _ = c.recv() => info!("Ctrl+C received"),
            _ = brk.recv() => info!("Ctrl+Break received"),
            _ = close.recv() => info!("console close received"),
            _ = rpc.notified() => info!("shutdown RPC received"),
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => info!("SIGINT received"),
            _ = rpc.notified() => info!("shutdown RPC received"),
        }
    }
}

/// MCP hub `ToolsChanged` → 同步到共享 [`ToolRegistry`]（正在执行的 Run 仍用快照）。
pub fn spawn_mcp_tool_sync(mcp: Arc<laji_mcp::McpHub>, tools: laji_tools::ToolRegistry) {
    use laji_mcp::{McpHub, McpHubEvent};
    tokio::spawn(async move {
        let mut rx = mcp.subscribe();
        loop {
            match rx.recv().await {
                Ok(McpHubEvent::ToolsChanged { server }) => {
                    let prefix = McpHub::namespace(&server);
                    let new_tools = mcp.tools_for(&server).await;
                    match tools.replace_namespace(&prefix, new_tools) {
                        Ok((added, removed)) => {
                            info!(
                                server = %server,
                                added = added.len(),
                                removed = removed.len(),
                                "mcp tools synced after hub event"
                            );
                        }
                        Err(e) => warn!(server = %server, error = %e, "mcp tools sync failed"),
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use tonic::metadata::MetadataValue;

    fn request_with(header: Option<&str>) -> Request<()> {
        let mut req = Request::new(());
        if let Some(h) = header {
            req.metadata_mut()
                .insert(AUTHORIZATION_HEADER, MetadataValue::try_from(h).unwrap());
        }
        req
    }

    #[test]
    fn interceptor_passes_without_token_requirement() {
        let unix = Endpoint::UnixSocket {
            path: PathBuf::from("/tmp/x.sock"),
        };
        let mut i = AuthInterceptor::for_endpoint(&unix);
        assert!(i.call(request_with(None)).is_ok());
        assert!(i.call(request_with(Some("Bearer whatever"))).is_ok());
    }

    #[test]
    fn interceptor_enforces_bearer_token_for_tcp() {
        let tcp = Endpoint::Tcp {
            addr: "127.0.0.1:1".parse().unwrap(),
            token: "secret".into(),
        };
        let mut i = AuthInterceptor::for_endpoint(&tcp);
        assert!(i.call(request_with(Some("Bearer secret"))).is_ok());

        let missing = i.call(request_with(None)).unwrap_err();
        assert_eq!(missing.code(), tonic::Code::Unauthenticated);
        assert!(missing.message().contains("missing"));

        let wrong = i.call(request_with(Some("Bearer secre"))).unwrap_err();
        assert_eq!(wrong.code(), tonic::Code::Unauthenticated);
        assert!(wrong.message().contains("invalid"));

        let no_scheme = i.call(request_with(Some("secret"))).unwrap_err();
        assert_eq!(no_scheme.code(), tonic::Code::Unauthenticated);
    }

    #[tokio::test]
    async fn tcp_bind_uses_loopback_random_port_and_fresh_token() {
        let a = bind(Transport::Tcp, "127.0.0.1:0".parse().unwrap())
            .await
            .unwrap();
        let b = bind(Transport::Tcp, "127.0.0.1:0".parse().unwrap())
            .await
            .unwrap();
        match (&a.endpoint, &b.endpoint) {
            (
                Endpoint::Tcp {
                    addr: aa,
                    token: at,
                },
                Endpoint::Tcp {
                    addr: ba,
                    token: bt,
                },
            ) => {
                assert!(aa.ip().is_loopback());
                assert_ne!(aa.port(), 0);
                assert_ne!(aa.port(), ba.port());
                assert_ne!(at, bt);
            }
            other => panic!("unexpected endpoints {other:?}"),
        }
        assert!(a.endpoint.probe(PROBE_TIMEOUT));
    }

    #[tokio::test]
    async fn claim_endpoint_removes_stale_and_rejects_live() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("daemon.endpoint");

        // 陈旧：端口已无人监听。
        let dead = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let dead_addr = dead.local_addr().unwrap();
        drop(dead);
        EndpointFile::new(
            Endpoint::Tcp {
                addr: dead_addr,
                token: "t".into(),
            },
            "test",
        )
        .write(&file)
        .unwrap();
        let legacy = tmp.path().join("legacy.sock");
        claim_endpoint(&file, Some(&legacy)).await.unwrap();
        assert!(!file.exists());

        // 损坏：删除后继续。
        std::fs::write(&file, "garbage").unwrap();
        claim_endpoint(&file, None).await.unwrap();
        assert!(!file.exists());

        // 在线：拒绝。
        let live = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        EndpointFile::new(
            Endpoint::Tcp {
                addr: live.local_addr().unwrap(),
                token: "t".into(),
            },
            "test",
        )
        .write(&file)
        .unwrap();
        let err = claim_endpoint(&file, None).await.unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::AddrInUse);
        assert!(file.exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn claim_endpoint_handles_legacy_socket() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("daemon.endpoint");
        let sock = tmp.path().join("daemon.sock");

        // 无监听者的 socket 文件 → 删除。
        drop(std::os::unix::net::UnixListener::bind(&sock).unwrap());
        claim_endpoint(&file, Some(&sock)).await.unwrap();
        assert!(!sock.exists());

        // 有监听者 → 拒绝。
        let _live = std::os::unix::net::UnixListener::bind(&sock).unwrap();
        let err = claim_endpoint(&file, Some(&sock)).await.unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::AddrInUse);
    }
}
