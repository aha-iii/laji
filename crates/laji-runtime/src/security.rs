//! 安全引擎的可热替换槽位。
//!
//! `[security]` 改动后整体换芯（与 `[permissions]` 的 `SwappableGovernance` 同构），
//! 但 hook 路径持有的是**长期引用**而不是一次性快照，因此需要一个共享槽位：
//! 换芯之后所有持有者立刻看到新策略。

use std::sync::{Arc, RwLock};

use laji_security::SecurityEngine;

/// `RwLock<Arc<SecurityEngine>>` 的语义化包装。
pub struct SecuritySlot {
    inner: RwLock<Arc<SecurityEngine>>,
}

impl SecuritySlot {
    pub fn new(initial: Arc<SecurityEngine>) -> Self {
        Self {
            inner: RwLock::new(initial),
        }
    }

    /// 原子换芯；此后所有评估走新策略。
    pub fn swap(&self, next: Arc<SecurityEngine>) {
        // 锁中毒只可能来自评估路径 panic；into_inner 保证换芯仍可用。
        *self.inner.write().unwrap_or_else(|p| p.into_inner()) = next;
    }

    pub fn get(&self) -> Arc<SecurityEngine> {
        self.inner.read().unwrap_or_else(|p| p.into_inner()).clone()
    }
}

impl std::fmt::Debug for SecuritySlot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SecuritySlot")
            .field("gates", &self.get().gate_ids())
            .finish()
    }
}
