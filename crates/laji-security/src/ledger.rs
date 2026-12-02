//! Run 级安全记账：让「一次 Run 内批量删除超阈值」这类**跨调用**约束成为可能。
//!
//! 闸门本身必须是 `&self` 的纯函数（可被并发调用），因此可变状态放在这里；
//! 实现使用 `Mutex` + 有界表，Run 结束后由调用方 [`Ledger::forget`] 清理。

use std::collections::HashMap;
use std::sync::Mutex;

/// 可累加的计数维度。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Counter {
    /// 本 Run 内累计删除的文件数。
    DeletedFiles,
    /// 本 Run 内累计的「越界写」尝试次数（仅统计，不参与判定）。
    EscalationAttempts,
}

impl Counter {
    fn slot(self) -> usize {
        match self {
            Self::DeletedFiles => 0,
            Self::EscalationAttempts => 1,
        }
    }
}

/// 单 Run 计数快照。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RunCounters {
    pub deleted_files: u64,
    pub escalation_attempts: u64,
}

/// **Port**：Run 级记账。实现可替换（如接入 SQLite 持久化）。
pub trait Ledger: Send + Sync {
    /// 累加并返回累加后的值。
    fn add(&self, run_id: &str, counter: Counter, delta: u64) -> u64;
    /// 只读当前值。
    fn get(&self, run_id: &str, counter: Counter) -> u64;
    /// Run 终态时调用，释放记账。
    fn forget(&self, run_id: &str);
}

/// 有界内存实现：最多跟踪 [`Self::CAPACITY`] 个 Run，超出后按插入顺序淘汰。
#[derive(Debug)]
pub struct MemoryLedger {
    inner: Mutex<Inner>,
}

const CAPACITY: usize = 512;

#[derive(Debug, Default)]
struct Inner {
    counts: HashMap<String, RunCounters>,
    order: Vec<String>,
}

impl Default for MemoryLedger {
    fn default() -> Self {
        Self {
            inner: Mutex::new(Inner::default()),
        }
    }
}

impl MemoryLedger {
    pub fn new() -> Self {
        Self::default()
    }
}

impl Ledger for MemoryLedger {
    fn add(&self, run_id: &str, counter: Counter, delta: u64) -> u64 {
        if run_id.is_empty() {
            return delta;
        }
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if !guard.counts.contains_key(run_id) {
            guard.order.push(run_id.to_string());
            if guard.order.len() > CAPACITY {
                if let Some(oldest) = guard.order.first().cloned() {
                    guard.counts.remove(&oldest);
                    guard.order.remove(0);
                }
            }
        }
        let entry = guard.counts.entry(run_id.to_string()).or_default();
        let slot = match counter {
            Counter::DeletedFiles => &mut entry.deleted_files,
            Counter::EscalationAttempts => &mut entry.escalation_attempts,
        };
        *slot = slot.saturating_add(delta);
        *slot
    }

    fn get(&self, run_id: &str, counter: Counter) -> u64 {
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let Some(c) = guard.counts.get(run_id) else {
            return 0;
        };
        match counter.slot() {
            0 => c.deleted_files,
            _ => c.escalation_attempts,
        }
    }

    fn forget(&self, run_id: &str) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.counts.remove(run_id);
        guard.order.retain(|r| r != run_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accumulates_per_run() {
        let l = MemoryLedger::new();
        assert_eq!(l.add("run1", Counter::DeletedFiles, 1), 1);
        assert_eq!(l.add("run1", Counter::DeletedFiles, 3), 4);
        assert_eq!(l.get("run1", Counter::DeletedFiles), 4);
        assert_eq!(l.get("run2", Counter::DeletedFiles), 0);
    }

    #[test]
    fn forget_releases_run() {
        let l = MemoryLedger::new();
        l.add("run1", Counter::DeletedFiles, 5);
        l.forget("run1");
        assert_eq!(l.get("run1", Counter::DeletedFiles), 0);
    }

    #[test]
    fn evicts_oldest_when_over_capacity() {
        let l = MemoryLedger::new();
        for i in 0..CAPACITY + 4 {
            l.add(&format!("r{i}"), Counter::DeletedFiles, 1);
        }
        assert_eq!(l.get("r0", Counter::DeletedFiles), 0);
        assert_eq!(
            l.get(&format!("r{}", CAPACITY + 3), Counter::DeletedFiles),
            1
        );
    }

    #[test]
    fn empty_run_id_is_not_tracked() {
        let l = MemoryLedger::new();
        assert_eq!(l.add("", Counter::DeletedFiles, 3), 3);
        assert_eq!(l.get("", Counter::DeletedFiles), 0);
    }
}
