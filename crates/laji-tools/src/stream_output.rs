//! 工具执行期间向 Loop 推送输出增量（`RunSideEvent::ToolOutputDelta`）。

use laji_core::{current_run, split_text_chunks, RunContext, RunSideEvent};

/// 已绑定到某次 tool call 的输出通道。
///
/// Run 上下文存放在 tokio task-local（`CURRENT_RUN`）中，而 task-local **不会**被
/// `tokio::spawn` 出的子任务继承。因此在后台任务里直接读 `current_run()` 只会拿到
/// `None`，增量被静默丢弃。需要从子任务推送输出的工具，必须在 spawn **之前**、于
/// 工具自身的 task 内调用 [`ToolOutputSink::capture`]，再把返回值移进子任务。
#[derive(Clone)]
pub struct ToolOutputSink {
    run: RunContext,
    call_id: String,
}

impl ToolOutputSink {
    /// 捕获当前 Run 与 active tool call；不在 Run 上下文内（单元测试、独立调用）
    /// 或尚无 active call 时返回 `None`，调用方据此退化为不推送。
    pub fn capture() -> Option<Self> {
        let run = current_run()?;
        let call_id = run.current_tool_call_id()?;
        Some(Self { run, call_id })
    }

    /// 追加一段输出到该 tool call 的时间线；空串为 no-op。
    /// 超 `[runtime.stream].max_terminal_stream_bytes` 后静默停止推送（`tool_finished` 仍带截断摘要）。
    pub fn push(&self, text: &str) {
        if text.is_empty() {
            return;
        }
        let limits = self.run.stream_limits();
        let max_delta = limits.max_terminal_delta_bytes;
        for chunk in split_text_chunks(text, max_delta) {
            if !self.run.try_reserve_terminal_stream(chunk.len()) {
                return;
            }
            self.run.publish(RunSideEvent::ToolOutputDelta {
                call_id: self.call_id.clone(),
                text_delta: chunk,
            });
        }
    }
}
