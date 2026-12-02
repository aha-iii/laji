//! Publish `RunSideEvent::ToolProgress` for the active tool call.

use laji_core::{current_run, RunSideEvent};

pub fn publish_tool_progress(phase: &str, detail: impl Into<String>, done: u32, total: u32) {
    let Some(ctx) = current_run() else {
        return;
    };
    let Some(call_id) = ctx.current_tool_call_id() else {
        return;
    };
    let _ = ctx.publish(RunSideEvent::ToolProgress {
        call_id,
        phase: phase.into(),
        detail: detail.into(),
        done,
        total,
    });
}
