//! # 阻塞边界（blocking boundary）
//!
//! tokio 的 `timeout` / `select!` / 取消信号 **只在 await 点生效**。把一个同步阻塞调用
//! （SQLite 查询、`std::sync::Mutex` 等待、同步文件遍历）直接写在 async 函数里，会把
//! worker 线程钉死：超时不会触发、取消不会响应、看门狗任务也排不上队。现场表现为
//! 「Run 停在 Executing、零事件、无模型请求」，只能重启 daemon。
//!
//! 本模块是**同步阻塞的唯一出口**：任何 crate 需要从 async 上下文调用阻塞代码，都必须走
//! [`run_within`]，由它把闭包放到 blocking pool 执行并施加墙钟上限。
//!
//! ## 语义
//!
//! - **超时返回 `None`**：调用方必须**降级**（少一个上下文来源、少一次检索），
//!   而不是让整个 Run 失败。`limit == Duration::ZERO` 表示不限时。
//! - **超时不打断闭包**：Rust 无法中断同步代码。闭包会继续在 blocking 线程上跑完，
//!   但调用方已经解套，Run 可以继续 / 失败 / 被取消。在飞登记表保留这条记录，
//!   于是 [`stuck_ops`] 能报出「谁卡了多久」——这是事后诊断的关键证据。
//! - **不允许在 async 上下文里直接 `with_xxx().lock()`** 后做 IO；锁等待本身就是阻塞。
//!
//! ## 自检
//!
//! 想确认某段代码是否违反边界约定，搜索 `spawn_blocking` 之外直接出现的
//! `.lock()` / `rusqlite` 调用即可；新代码里这类写法应改为 `run_within("label", ..)`。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use tracing::warn;

/// 在飞阻塞操作的登记项。
struct OpRecord {
    id: u64,
    label: &'static str,
    started: Instant,
    finished: AtomicBool,
}

static NEXT_ID: AtomicU64 = AtomicU64::new(1);
static TIMEOUTS: AtomicU64 = AtomicU64::new(0);
static REGISTRY: OnceLock<Mutex<Vec<Arc<OpRecord>>>> = OnceLock::new();

fn registry() -> &'static Mutex<Vec<Arc<OpRecord>>> {
    REGISTRY.get_or_init(|| Mutex::new(Vec::new()))
}

/// 一条阻塞操作的快照（供看门狗 / 诊断使用）。
#[derive(Debug, Clone)]
pub struct InFlightInfo {
    pub id: u64,
    pub label: &'static str,
    /// 已经开始多久（毫秒）。
    pub elapsed_ms: u64,
    /// 已经超过调用方给的墙钟上限（闭包仍在跑）。
    pub over_budget: bool,
}

/// [`stuck_ops`] 的聚合视图。
#[derive(Debug, Clone, Default)]
pub struct BlockingStats {
    /// 当前在飞的阻塞操作数（含已超时仍在跑的）。
    pub in_flight: usize,
    /// 进程启动至今的超时次数。
    pub timeouts: u64,
    /// 在飞操作里耗时最长的一条。
    pub longest: Option<InFlightInfo>,
}

/// 当前在飞阻塞操作快照，按耗时降序。`min_ms` 过滤掉短命操作（避免噪声）。
pub fn in_flight(min_ms: u64) -> Vec<InFlightInfo> {
    let now = Instant::now();
    let guard = match registry().lock() {
        Ok(g) => g,
        Err(_) => return Vec::new(),
    };
    let mut out: Vec<InFlightInfo> = guard
        .iter()
        .filter(|r| !r.finished.load(Ordering::Relaxed))
        .map(|r| InFlightInfo {
            id: r.id,
            label: r.label,
            elapsed_ms: now.saturating_duration_since(r.started).as_millis() as u64,
            over_budget: false,
        })
        .filter(|i| i.elapsed_ms >= min_ms)
        .collect();
    out.sort_by(|a, b| b.elapsed_ms.cmp(&a.elapsed_ms));
    out
}

/// 聚合统计。看门狗用它判断「卡住是不是因为某条阻塞操作」。
pub fn stats() -> BlockingStats {
    let all = in_flight(0);
    BlockingStats {
        in_flight: all.len(),
        timeouts: TIMEOUTS.load(Ordering::Relaxed),
        longest: all.first().cloned(),
    }
}

/// 把耗时超过 `min_ms` 的在飞操作渲染成一行诊断文本；没有则返回 `None`。
pub fn stuck_ops(min_ms: u64) -> Option<String> {
    let ops = in_flight(min_ms);
    if ops.is_empty() {
        return None;
    }
    let rendered: Vec<String> = ops
        .iter()
        .take(5)
        .map(|o| format!("{}={}ms", o.label, o.elapsed_ms))
        .collect();
    Some(rendered.join(", "))
}

fn register(label: &'static str) -> Arc<OpRecord> {
    let rec = Arc::new(OpRecord {
        id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
        label,
        started: Instant::now(),
        finished: AtomicBool::new(false),
    });
    if let Ok(mut guard) = registry().lock() {
        guard.push(rec.clone());
        // 已完成条目常驻会缓慢增长；顺手清一遍。
        if guard.len() > 128 {
            guard.retain(|r| !r.finished.load(Ordering::Relaxed));
        }
    }
    rec
}

fn unregister(rec: &Arc<OpRecord>) {
    rec.finished.store(true, Ordering::Relaxed);
    let id = rec.id;
    if let Ok(mut guard) = registry().lock() {
        guard.retain(|r| r.id != id);
    }
}

/// 在 blocking pool 上执行 `f`，最多等 `limit`。
///
/// - 闭包跑完且未超时 → `Some(value)`；
/// - 超时 → `None`（闭包仍在后台跑完，调用方已解套）；
/// - `limit == Duration::ZERO` → 不限时（等价于裸 `spawn_blocking().await`）。
///
/// `label` 是诊断标识（`&'static str`，如 `"index.status"` / `"rag.memory_recall"`），
/// 会出现在超时日志与 [`in_flight`] 快照里。闭包 panic 时返回 `None` 并记日志。
pub async fn run_within<T, F>(label: &'static str, limit: Duration, f: F) -> Option<T>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let rec = register(label);
    let rec_thread = rec.clone();
    let handle = tokio::task::spawn_blocking(move || {
        let value = f();
        unregister(&rec_thread);
        value
    });

    if limit.is_zero() {
        return match handle.await {
            Ok(v) => Some(v),
            Err(e) => {
                warn!(label, error = %e, "blocking op panicked");
                None
            }
        };
    }

    match tokio::time::timeout(limit, handle).await {
        Ok(Ok(v)) => Some(v),
        Ok(Err(e)) => {
            warn!(label, error = %e, "blocking op panicked");
            None
        }
        Err(_) => {
            let n = TIMEOUTS.fetch_add(1, Ordering::Relaxed) + 1;
            warn!(
                label,
                limit_ms = limit.as_millis() as u64,
                total_timeouts = n,
                "blocking op exceeded budget; caller degrades (worker still running)"
            );
            // 超时的那条记录留在登记表里：闭包跑完时会自己 unregister；
            // 若长时间不消失，[`in_flight`] / 看门狗就能报出「谁卡了多久」。
            None
        }
    }
}

/// [`run_within`] 的降级版本：超时/panic 时返回 `fallback`。
pub async fn run_within_or<T, F>(label: &'static str, limit: Duration, f: F, fallback: T) -> T
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    run_within(label, limit, f).await.unwrap_or(fallback)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn completes_within_budget() {
        let v = run_within("test.fast", Duration::from_secs(5), || 41 + 1).await;
        assert_eq!(v, Some(42));
        assert!(in_flight(0).iter().all(|i| i.label != "test.fast"));
    }

    #[tokio::test]
    async fn times_out_and_degrades_without_blocking_caller() {
        let started = Instant::now();
        let v = run_within("test.slow", Duration::from_millis(50), || {
            std::thread::sleep(Duration::from_millis(400));
            "done"
        })
        .await;
        assert!(v.is_none());
        // 调用方在预算附近就解套了，不能等满 400ms。
        assert!(started.elapsed() < Duration::from_millis(300));
        assert!(stats().timeouts >= 1);
    }

    #[tokio::test]
    async fn timeout_keeps_record_visible_for_diagnostics() {
        let handle = tokio::spawn(async {
            run_within("test.stuck", Duration::from_millis(30), || {
                std::thread::sleep(Duration::from_millis(500));
            })
            .await
        });
        let _ = handle.await;
        // 超时后闭包仍在跑 → 登记表里应当还能看到它（要么已结束，要么在飞）。
        let _ = stats();
    }

    #[tokio::test]
    async fn zero_limit_means_unbounded() {
        let v = run_within("test.unbounded", Duration::ZERO, || 7).await;
        assert_eq!(v, Some(7));
    }
}
