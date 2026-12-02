//! 按 run_id 串行化压缩，避免与并发 chat 交错修改同一 message 列表。

use std::collections::HashMap;
use std::sync::Arc;

use tokio::sync::{Mutex, RwLock};

/// 每个 run 一把互斥锁；`Clone` 共享全局表。
#[derive(Clone, Default)]
pub struct CompactionLock {
    inner: Arc<RwLock<HashMap<String, Arc<Mutex<()>>>>>,
}

impl CompactionLock {
    pub async fn with_run<R, Fut, F>(&self, run_id: &str, f: F) -> R
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = R>,
    {
        let mutex = {
            let read = self.inner.read().await;
            if let Some(m) = read.get(run_id) {
                m.clone()
            } else {
                drop(read);
                let mut write = self.inner.write().await;
                write
                    .entry(run_id.to_string())
                    .or_insert_with(|| Arc::new(Mutex::new(())))
                    .clone()
            }
        };
        let _guard = mutex.lock().await;
        f().await
    }
}
