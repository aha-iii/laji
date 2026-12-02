//! 「临时放开」：在给定时长内把「需要确认」降为放行。
//!
//! 状态只有两样：一个给治理链读的布尔标志，和一个到期时间戳。收回由本模块的后台
//! 任务负责——**不能**只在下次设置时检查，否则用户点开之后不再操作，窗口就永远
//! 关不上了。
//!
//! 注意放开的是「问不问」，不是「安不安全」：`Deny`（受保护路径、出厂硬拒）不受
//! 影响，这条由 `laji-policy` 的治理链保证。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// 放开时长上限：24 小时。再长就不叫「临时」了。
pub const MAX_MINUTES: u32 = 24 * 60;

/// 到期检查间隔；放开窗口的收回精度即此值。
const REAP_INTERVAL: Duration = Duration::from_secs(5);

pub struct Relax {
    active: Arc<AtomicBool>,
    /// 到期时刻（Unix 秒）；`0` = 未设置。
    deadline: AtomicU64,
}

impl Relax {
    pub fn new() -> Self {
        Self {
            active: Arc::new(AtomicBool::new(false)),
            deadline: AtomicU64::new(0),
        }
    }

    /// 治理链读的那个标志。
    pub fn flag(&self) -> Arc<AtomicBool> {
        self.active.clone()
    }

    /// 设置放开时长（分钟），返回设置后的剩余秒数。`0` = 立即收回。
    pub fn set(&self, minutes: u32) -> u32 {
        let minutes = minutes.min(MAX_MINUTES);
        if minutes == 0 {
            self.active.store(false, Ordering::Relaxed);
            self.deadline.store(0, Ordering::Relaxed);
            return 0;
        }
        self.active.store(true, Ordering::Relaxed);
        self.deadline
            .store(now_secs() + u64::from(minutes) * 60, Ordering::Relaxed);
        minutes * 60
    }

    /// 当前剩余秒数；未处于放开状态时为 `0`。
    pub fn seconds_left(&self) -> u32 {
        if !self.active.load(Ordering::Relaxed) {
            return 0;
        }
        let deadline = self.deadline.load(Ordering::Relaxed);
        deadline.saturating_sub(now_secs()).min(u64::from(u32::MAX)) as u32
    }

    /// 到期即收回。由 [`Self::run`] 周期调用；单独暴露便于单测。
    pub fn reap(&self) {
        if !self.active.load(Ordering::Relaxed) {
            return;
        }
        let deadline = self.deadline.load(Ordering::Relaxed);
        if deadline != 0 && now_secs() >= deadline {
            self.active.store(false, Ordering::Relaxed);
            self.deadline.store(0, Ordering::Relaxed);
        }
    }

    /// 后台收回任务；由 boot 起一次，随进程存活。
    pub async fn run(self: Arc<Self>) {
        loop {
            tokio::time::sleep(REAP_INTERVAL).await;
            self.reap();
        }
    }
}

impl Default for Relax {
    fn default() -> Self {
        Self::new()
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zero_minutes_is_immediately_off() {
        let r = Relax::new();
        r.set(30);
        assert!(r.flag().load(Ordering::Relaxed));
        assert_eq!(r.set(0), 0);
        assert!(!r.flag().load(Ordering::Relaxed));
        assert_eq!(r.seconds_left(), 0);
    }

    #[test]
    fn set_reports_remaining_and_clamps() {
        let r = Relax::new();
        assert_eq!(r.set(30), 30 * 60);
        assert!((r.seconds_left() as i64 - 30 * 60).abs() <= 1);
        // 超过上限按上限截断。
        assert_eq!(r.set(99_999), MAX_MINUTES * 60);
    }

    #[test]
    fn reap_clears_after_deadline() {
        let r = Relax::new();
        r.set(1);
        // 手动把到期时刻拨到过去，模拟时间流逝——不睡一分钟。
        r.deadline
            .store(now_secs().saturating_sub(1), Ordering::Relaxed);
        r.reap();
        assert!(!r.flag().load(Ordering::Relaxed));
        assert_eq!(r.seconds_left(), 0);
    }
}
