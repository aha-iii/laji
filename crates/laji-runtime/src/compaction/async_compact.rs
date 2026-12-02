//! 后台 LLM 摘要：pre 阶段同步完成后，在 turn 间隙跑 summarize。

use std::collections::HashMap;
use std::sync::Arc;

use laji_core::ChatMessage;
use tokio::sync::{oneshot, RwLock};
use tokio::task::JoinHandle;
use tracing::warn;

use super::CompactionOutcome;

pub type AsyncCompactPayload = Option<(CompactionOutcome, Vec<ChatMessage>)>;

#[derive(Clone, Default)]
pub struct AsyncCompactRegistry {
    pending: Arc<RwLock<HashMap<String, JoinHandle<()>>>>,
    waiters: Arc<RwLock<HashMap<String, oneshot::Receiver<AsyncCompactPayload>>>>,
}

impl AsyncCompactRegistry {
    pub async fn spawn(
        &self,
        run_id: String,
        fut: impl std::future::Future<Output = AsyncCompactPayload> + Send + 'static,
    ) {
        let (tx, rx) = oneshot::channel();
        self.waiters.write().await.insert(run_id.clone(), rx);
        let pending = self.pending.clone();
        let run_id_log = run_id.clone();
        let handle = tokio::spawn(async move {
            let outcome = fut.await;
            if tx.send(outcome).is_err() {
                warn!(%run_id_log, "async compact result dropped (run ended?)");
            }
            pending.write().await.remove(&run_id_log);
        });
        self.pending.write().await.insert(run_id, handle);
    }

    pub async fn is_pending(&self, run_id: &str) -> bool {
        self.waiters.read().await.contains_key(run_id)
    }

    pub async fn await_result(&self, run_id: &str) -> AsyncCompactPayload {
        let rx = self.waiters.write().await.remove(run_id)?;
        match rx.await {
            Ok(v) => v,
            Err(_) => None,
        }
    }

    pub async fn cancel(&self, run_id: &str) {
        if let Some(h) = self.pending.write().await.remove(run_id) {
            h.abort();
        }
        self.waiters.write().await.remove(run_id);
    }
}
