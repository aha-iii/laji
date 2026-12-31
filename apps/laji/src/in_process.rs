//! 默认进程内 Host：同进程起私有 gRPC，CLI 仍走现有 tonic 客户端。
//! 外部 daemon：`LAJI_USE_DAEMON=1` 或 `laji … --daemon`。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use laji_core::Endpoint;
use laji_host::{serve_embedded, EmbeddedEndpoint};
use tokio::sync::Mutex;

struct EmbeddedHost {
    endpoint: Endpoint,
    _shutdown: Arc<tokio::sync::Notify>,
    _join: tokio::task::JoinHandle<()>,
}

static EMBEDDED: OnceLock<Mutex<Option<EmbeddedHost>>> = OnceLock::new();
static FORCE_EXTERNAL: AtomicBool = AtomicBool::new(false);

fn embedded_slot() -> &'static Mutex<Option<EmbeddedHost>> {
    EMBEDDED.get_or_init(|| Mutex::new(None))
}

pub fn set_prefer_external_daemon(v: bool) {
    FORCE_EXTERNAL.store(v, Ordering::SeqCst);
}

/// Prefer external `laji serve` when set.
pub fn prefer_external_daemon() -> bool {
    if FORCE_EXTERNAL.load(Ordering::SeqCst) {
        return true;
    }
    matches!(
        std::env::var("LAJI_USE_DAEMON").ok().as_deref(),
        Some("1") | Some("true") | Some("yes")
    )
}

pub async fn ensure_embedded_endpoint() -> Result<Endpoint, Box<dyn std::error::Error>> {
    let mut guard = embedded_slot().lock().await;
    if let Some(h) = guard.as_ref() {
        return Ok(h.endpoint.clone());
    }
    laji_model::desktop_keys::enable_local();
    let (ep, shutdown, join) = serve_embedded().await.map_err(|e| e.to_string())?;
    let endpoint = embedded_to_endpoint(&ep)?;
    *guard = Some(EmbeddedHost {
        endpoint: endpoint.clone(),
        _shutdown: shutdown,
        _join: join,
    });
    Ok(endpoint)
}

fn embedded_to_endpoint(ep: &EmbeddedEndpoint) -> Result<Endpoint, Box<dyn std::error::Error>> {
    let addr: std::net::SocketAddr = ep
        .addr
        .parse()
        .map_err(|e| format!("embedded addr {}: {e}", ep.addr))?;
    Ok(Endpoint::Tcp {
        addr,
        token: ep.token.clone(),
    })
}
