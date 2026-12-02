//! Standalone（`laji serve`）与 Embedded（同进程私有 gRPC）serve。

use std::net::SocketAddr;
use std::sync::Arc;

use laji_core::{endpoint_file_path, Endpoint, EndpointFile, Transport};
use tonic::service::interceptor::InterceptedService;
use tonic::transport::Server;
use tracing::info;

use crate::boot::{boot_host, BootError, BootOptions};
use crate::lifecycle;
use crate::services::{DaemonServiceImpl, SessionServiceImpl};
use crate::state::DaemonState;

#[derive(Debug, thiserror::Error)]
pub enum ServeError {
    #[error("{0}")]
    Boot(#[from] BootError),
    #[error("{0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Msg(String),
}

/// Endpoint returned to Desktop after embedded bind (no shared endpoint file).
#[derive(Debug, Clone, serde::Serialize)]
pub struct EmbeddedEndpoint {
    pub kind: String,
    pub addr: String,
    pub token: String,
    pub version: String,
}

const GRPC_MAX_MESSAGE_BYTES: usize = 16 * 1024 * 1024;

async fn serve_grpc(
    state: Arc<DaemonState>,
    mcp: Arc<laji_mcp::McpHub>,
    endpoint: Endpoint,
    incoming: std::pin::Pin<
        Box<dyn tokio_stream::Stream<Item = std::io::Result<lifecycle::Conn>> + Send>,
    >,
) -> Result<(), ServeError> {
    let auth = lifecycle::AuthInterceptor::for_endpoint(&endpoint);
    let shutdown = state.shutdown.clone();
    let mcp_shutdown = mcp.clone();
    let serve = Server::builder()
        .add_service(InterceptedService::new(
            laji_protocol::AgentDaemonServer::new(DaemonServiceImpl {
                state: state.clone(),
                mcp: mcp.clone(),
            })
            .max_decoding_message_size(GRPC_MAX_MESSAGE_BYTES)
            .max_encoding_message_size(GRPC_MAX_MESSAGE_BYTES),
            auth.clone(),
        ))
        .add_service(InterceptedService::new(
            laji_protocol::AgentSessionServer::new(SessionServiceImpl { state })
                .max_decoding_message_size(GRPC_MAX_MESSAGE_BYTES)
                .max_encoding_message_size(GRPC_MAX_MESSAGE_BYTES),
            auth,
        ))
        .serve_with_incoming_shutdown(incoming, lifecycle::wait_for_shutdown(shutdown))
        .await;
    mcp_shutdown.shutdown().await;
    serve.map_err(|e| ServeError::Msg(e.to_string()))
}

/// Headless / CI：写共享 endpoint 文件并阻塞 serve（`laji serve`）。
pub async fn serve_standalone() -> Result<(), ServeError> {
    let booted = boot_host(BootOptions::default()).await?;
    let transport = booted
        .config
        .daemon
        .listen_mode()
        .map_err(|e| ServeError::Msg(e.to_string()))?
        .resolve()
        .map_err(|e| ServeError::Msg(e.to_string()))?;
    let tcp_bind = booted
        .config
        .daemon
        .tcp_bind_addr()
        .map_err(|e| ServeError::Msg(e.to_string()))?;

    let endpoint_file = endpoint_file_path();
    let legacy_socket = cfg!(unix).then(laji_core::socket_path);
    lifecycle::claim_endpoint(&endpoint_file, legacy_socket.as_deref()).await?;

    let bound = match lifecycle::bind(transport, tcp_bind).await {
        Ok(b) => b,
        Err(e) => {
            booted.mcp.shutdown().await;
            return Err(ServeError::Msg(format!("bind {transport:?}: {e}")));
        }
    };
    let endpoint = bound.endpoint.clone();
    booted.state.set_endpoint_display(endpoint.display());

    let pid = lifecycle::write_pid_file()?;
    EndpointFile::new(endpoint.clone(), laji_protocol::VERSION)
        .write(&endpoint_file)
        .map_err(|e| ServeError::Msg(e.to_string()))?;

    info!(
        endpoint = %endpoint.display(),
        endpoint_file = %endpoint_file.display(),
        pid = %pid.display(),
        "laji serve listening (standalone via laji-host)"
    );

    let incoming = bound.into_incoming();
    let result = serve_grpc(booted.state, booted.mcp, endpoint.clone(), incoming).await;
    lifecycle::cleanup(&endpoint, &endpoint_file, &pid);
    result
}

/// 同进程私有 gRPC：仅 loopback TCP，**不写**共享 `daemon.endpoint`。
pub async fn serve_embedded() -> Result<
    (
        EmbeddedEndpoint,
        Arc<tokio::sync::Notify>,
        tokio::task::JoinHandle<()>,
    ),
    ServeError,
> {
    let booted = boot_host(BootOptions::default()).await?;
    let bind_addr: SocketAddr = "127.0.0.1:0"
        .parse()
        .map_err(|e| ServeError::Msg(format!("{e}")))?;
    let bound = match lifecycle::bind(Transport::Tcp, bind_addr).await {
        Ok(b) => b,
        Err(e) => {
            booted.mcp.shutdown().await;
            return Err(ServeError::Msg(format!("bind tcp: {e}")));
        }
    };
    let endpoint = bound.endpoint.clone();
    booted.state.set_endpoint_display(endpoint.display());

    let token = endpoint.token().unwrap_or("").to_string();
    let addr = match &endpoint {
        Endpoint::Tcp { addr, .. } => addr.to_string(),
        other => other.display(),
    };
    let ep = EmbeddedEndpoint {
        kind: "tcp".into(),
        addr,
        token,
        version: laji_protocol::VERSION.to_string(),
    };

    let incoming = bound.into_incoming();
    let shutdown = booted.state.shutdown.clone();
    let state = booted.state;
    let mcp = booted.mcp;
    let ep_clone = endpoint.clone();
    let handle = tokio::spawn(async move {
        if let Err(e) = serve_grpc(state, mcp, ep_clone, incoming).await {
            tracing::error!(error = %e, "embedded host serve ended");
        }
    });
    Ok((ep, shutdown, handle))
}
