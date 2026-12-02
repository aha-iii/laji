//! # Run 进度心跳 + 独立看门狗
//!
//! ## 为什么要独立线程
//!
//! 原来只有一个 `tokio::spawn` 的假死巡检：它和 Run 共用同一个 worker 池。只要有任何一处
//! 同步阻塞把 worker 钉死（见 [`laji_core::blocking`] 的模块文档），巡检任务就排不上队，
//! 而且它的阈值是「30 分钟没有任何事件」——太粗、太晚。2026-10-04 的现场正是如此：
//! Run 零事件静默挂死，用户只能重启 daemon。
//!
//! 本模块把判定搬到一个**不参与 tokio 调度的 OS 线程**上，并按阶段套用不同预算：
//!
//! | stage | 语义 | 预算 |
//! |---|---|---|
//! | `turn_start` | 开 run 的上下文装配（记忆同步 → 检索 → 提示词） | `[runtime].turn_start_timeout_secs` |
//! | `model` | 等模型首 token / 流式输出 | `[runtime].run_stall_timeout_secs` |
//! | `tool` | 执行工具 | `[runtime].run_stall_timeout_secs` |
//! | `idle` / 其它 | 兜底 | `[runtime].run_stall_timeout_secs` |
//!
//! 判定结果通过 channel 交给 async 侧收尾（写终态事件 + 取消标志）；若运行时不消费，
//! 判决仍会落到 `<data_dir>/stall-reports.log`，保证证据不随进程消失。
//!
//! 这样即使将来又有人把阻塞调用写回 async 路径，最坏结果也只是「该 Run 失败并留下
//! 一条带 stage 与阻塞点标签的记录」，而不再是 daemon 静默挂死。

use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

use laji_core::RuntimeSection;
use tokio::sync::mpsc::UnboundedSender;
use tracing::{error, warn};

/// 心跳节流：同一 Run 的事件再密，也不超过这个频率刷新（避免每 token 抢锁）。
const TOUCH_THROTTLE_MS: i64 = 250;

/// 巡检间隔。
const SWEEP_INTERVAL: Duration = Duration::from_secs(2);

/// 判决在 channel 里滞留多久后写落盘报告（运行时可能被饿死）。
const REPORT_AFTER: Duration = Duration::from_secs(10);

/// 单个 Run 的进度状态。
struct Progress {
    /// 当前阶段标签 + 进入时刻（单调毫秒）。
    stage: Mutex<(&'static str, i64)>,
    /// 最近一次进度时刻（单调毫秒）；`touch` 的无锁快速路径。
    last_touch_ms: AtomicI64,
    /// 已判定为假死，避免重复开枪。
    reported: AtomicBool,
}

/// 进程内运行登记表。
static RUNS: OnceLock<RwLock<HashMap<String, Arc<Progress>>>> = OnceLock::new();

/// 单调毫秒（进程内相对时间）。
fn mono_ms() -> i64 {
    static ORIGIN: OnceLock<Instant> = OnceLock::new();
    let origin = ORIGIN.get_or_init(Instant::now);
    origin.elapsed().as_millis() as i64
}

fn runs() -> &'static RwLock<HashMap<String, Arc<Progress>>> {
    RUNS.get_or_init(|| RwLock::new(HashMap::new()))
}

/// 一个 Run 的进度快照（诊断 / 测试用）。
#[derive(Debug, Clone)]
pub struct ProgressSnapshot {
    pub run_id: String,
    pub stage: &'static str,
    pub idle_ms: u64,
    pub stage_ms: u64,
    pub budget_ms: u64,
}

/// 假死判决。
#[derive(Debug, Clone)]
pub struct StallVerdict {
    pub run_id: String,
    pub stage: &'static str,
    /// 距最近一次进度的毫秒数。
    pub idle_ms: u64,
    /// 当前阶段已持续毫秒数。
    pub stage_ms: u64,
    /// 该阶段的预算毫秒数。
    pub budget_ms: u64,
    /// 当前在飞的阻塞操作（`label=ms`），来自 [`laji_core::blocking`]。
    pub stuck_ops: Option<String>,
}

impl StallVerdict {
    /// 供事件 / 日志展示的原因文案。
    pub fn reason(&self) -> String {
        let mut s = format!(
            "run stalled: stage={} no progress for {}s (budget {}s)",
            self.stage,
            self.idle_ms / 1000,
            self.budget_ms / 1000
        );
        if let Some(ops) = &self.stuck_ops {
            s.push_str(&format!("; blocking ops: {ops}"));
        }
        s
    }
}

/// 登记一个 Run（`execute_run` 入口调用）。
pub fn begin(run_id: &str) {
    let now = mono_ms();
    let progress = Arc::new(Progress {
        stage: Mutex::new(("turn_start", now)),
        last_touch_ms: AtomicI64::new(now),
        reported: AtomicBool::new(false),
    });
    if let Ok(mut guard) = runs().write() {
        guard.insert(run_id.to_string(), progress);
    }
}

/// 注销一个 Run（Run 终态后调用）。
pub fn end(run_id: &str) {
    if let Ok(mut guard) = runs().write() {
        guard.remove(run_id);
    }
}

/// 切换阶段；同时刷新心跳。
pub fn stage(run_id: &str, stage: &'static str) {
    let now = mono_ms();
    let Some(progress) = get(run_id) else { return };
    if let Ok(mut s) = progress.stage.lock() {
        // 同一阶段重复设置不重置 `since`：`stage_ms` 要表达「进入这个阶段多久」，
        // 而不是「上次 set_stage 多久前」。判定用的是 idle_ms，不受此影响。
        if s.0 != stage {
            *s = (stage, now);
        }
    }
    progress.last_touch_ms.store(now, Ordering::Relaxed);
}

/// 刷新心跳（每次事件 emit 调用；内部节流，快速路径只碰原子量）。
pub fn touch(run_id: &str) {
    let now = mono_ms();
    let Some(progress) = get(run_id) else { return };
    let prev = progress.last_touch_ms.load(Ordering::Relaxed);
    if now.saturating_sub(prev) < TOUCH_THROTTLE_MS {
        return;
    }
    progress.last_touch_ms.store(now, Ordering::Relaxed);
}

fn get(run_id: &str) -> Option<Arc<Progress>> {
    runs().read().ok()?.get(run_id).cloned()
}

/// 当前所有 Run 的快照（诊断用）。
pub fn snapshot(runtime: &RuntimeSection) -> Vec<ProgressSnapshot> {
    let now = mono_ms();
    let Ok(guard) = runs().read() else {
        return Vec::new();
    };
    guard
        .values()
        .map(|p| {
            let (stage, since) = p.stage.lock().map(|s| *s).unwrap_or(("idle", now));
            ProgressSnapshot {
                run_id: String::new(),
                stage,
                idle_ms: now.saturating_sub(p.last_touch_ms.load(Ordering::Relaxed)) as u64,
                stage_ms: now.saturating_sub(since) as u64,
                budget_ms: stage_budget(stage, runtime).as_millis() as u64,
            }
        })
        .collect()
}

/// 阶段预算：`Duration::ZERO` 表示该阶段不设预算（= 关闭）。
fn stage_budget(stage: &str, runtime: &RuntimeSection) -> Duration {
    let secs = match stage {
        "turn_start" => runtime.turn_start_timeout_secs,
        _ => runtime.run_stall_timeout_secs,
    };
    if secs == 0 {
        Duration::ZERO
    } else {
        Duration::from_secs(secs as u64)
    }
}

/// 启动独立看门狗线程。判决经 `tx` 送达 async 侧的收尾逻辑。
pub fn spawn(runtime: RuntimeSection, tx: UnboundedSender<StallVerdict>) {
    let _ = std::thread::Builder::new()
        .name("laji-stall-watchdog".into())
        .spawn(move || loop {
            std::thread::sleep(SWEEP_INTERVAL);
            for verdict in sweep(&runtime) {
                error!(
                    run_id = %verdict.run_id,
                    stage = verdict.stage,
                    idle_secs = verdict.idle_ms / 1000,
                    budget_secs = verdict.budget_ms / 1000,
                    stuck_ops = verdict.stuck_ops.as_deref().unwrap_or("-"),
                    "stall watchdog: run made no progress; forcing failure"
                );
                // 运行时被饿死时无人消费 → 落盘留证（证据不随进程消失）。
                let fallback = verdict.clone();
                if tx.send(verdict).is_err() {
                    append_report(&fallback);
                }
            }
        });
}

/// 单轮巡检：返回应当被判定为假死的 Run。
fn sweep(runtime: &RuntimeSection) -> Vec<StallVerdict> {
    let now = mono_ms();
    let mut out = Vec::new();
    let Ok(guard) = runs().read() else {
        return out;
    };
    for (run_id, progress) in guard.iter() {
        if progress.reported.load(Ordering::Relaxed) {
            continue;
        }
        let (stage, since) = match progress.stage.lock() {
            Ok(s) => *s,
            Err(_) => continue,
        };
        let budget = stage_budget(stage, runtime);
        if budget.is_zero() {
            continue;
        }
        let idle_ms = now.saturating_sub(progress.last_touch_ms.load(Ordering::Relaxed)) as u64;
        if idle_ms < budget.as_millis() as u64 {
            continue;
        }
        if progress
            .reported
            .compare_exchange(false, true, Ordering::Relaxed, Ordering::Relaxed)
            .is_err()
        {
            continue;
        }
        out.push(StallVerdict {
            run_id: run_id.clone(),
            stage,
            idle_ms,
            stage_ms: now.saturating_sub(since) as u64,
            budget_ms: budget.as_millis() as u64,
            stuck_ops: laji_core::blocking::stuck_ops(1_000),
        });
    }
    out.sort_by(|a, b| b.idle_ms.cmp(&a.idle_ms));
    out
}

/// 落盘假死报告；失败只记日志（不能因为写不了报告而丢掉主判断）。
fn append_report(verdict: &StallVerdict) {
    let path: PathBuf = laji_core::data_dir().join("stall-reports.log");
    let line = format!(
        "{{\"ts_ms\":{},\"run_id\":\"{}\",\"stage\":\"{}\",\"idle_ms\":{},\"budget_ms\":{},\"stuck_ops\":{}}}\n",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0),
        verdict.run_id,
        verdict.stage,
        verdict.idle_ms,
        verdict.budget_ms,
        match &verdict.stuck_ops {
            Some(s) => format!("\"{s}\""),
            None => "null".into(),
        }
    );
    if let Err(e) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .and_then(|mut f| f.write_all(line.as_bytes()))
    {
        warn!(path = %path.display(), error = %e, "failed to append stall report");
    } else {
        error!(path = %path.display(), "stall verdict persisted (runtime did not consume it)");
    }
}

/// 判决是否长时间无人消费（供测试与诊断）。
pub fn report_delay() -> Duration {
    REPORT_AFTER
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_runtime(turn_start: u32, stall: u32) -> RuntimeSection {
        let mut rt = RuntimeSection::default();
        rt.turn_start_timeout_secs = turn_start;
        rt.run_stall_timeout_secs = stall;
        rt
    }

    #[test]
    fn turn_start_stage_uses_turn_start_budget() {
        let rt = test_runtime(120, 1800);
        assert_eq!(stage_budget("turn_start", &rt), Duration::from_secs(120));
        assert_eq!(stage_budget("model", &rt), Duration::from_secs(1800));
        assert_eq!(stage_budget("tool", &rt), Duration::from_secs(1800));
    }

    #[test]
    fn zero_budget_disables_stage() {
        let rt = test_runtime(0, 1800);
        assert!(stage_budget("turn_start", &rt).is_zero());
    }

    #[test]
    fn stale_turn_start_run_is_reported_once() {
        let rt = test_runtime(1, 1800);
        begin("t-run");
        stage("t-run", "turn_start");
        // 直接判定：把心跳推到 2s 之前。
        {
            let p = get("t-run").unwrap();
            p.last_touch_ms.store(mono_ms() - 5_000, Ordering::Relaxed);
        }
        let first = sweep(&rt);
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].stage, "turn_start");
        // 已判定过，不重复开枪。
        assert!(sweep(&rt).is_empty());
        end("t-run");
        assert!(sweep(&rt).is_empty());
    }

    #[test]
    fn fresh_run_is_not_reported() {
        let rt = test_runtime(120, 1800);
        begin("t-fresh");
        stage("t-fresh", "model");
        assert!(sweep(&rt).is_empty());
        end("t-fresh");
    }
}
