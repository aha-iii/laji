//! 工具输出体积治理：超过阈值的输出落盘 + 短引用进模型 / 事件流。
//!
//! `output` 同时进模型上下文与 run 事件流（UI），因此对所有工具统一生效，
//! 避免单条 `ToolFinished` 帧过大、全量重放时叠加越过客户端 gRPC 接收上限。
//!
//! 例外：**交付物类**工具（子代理报告）按 per-tool 预算放宽——见 [`limits_for_tool`]。

use std::path::Path;

use laji_core::{
    format_spill_body, format_spill_reference, spill_relative_path, AgentError, SideSpillLimits,
    ToolInvocationResult,
};
use laji_tools::{
    truncate_output_with, RESUME_SUBAGENT_TOOL, SEND_SUBAGENT_TOOL, SUBAGENT_TOOL,
    WAIT_SUBAGENT_TOOL,
};
use tracing::warn;

/// 交付物类工具的单次 spill 阈值。
///
/// 子代理报告是「交付物」，不该与 MCP/shell 的偶发大 dump 共用 32KiB 阈值 + 2KiB 头部预览：
/// 一到手就该尽量完整。超此值仍落盘，但预览放大到 [`DELIVERABLE_SPILL_PREVIEW_BYTES`]。
pub const DELIVERABLE_SPILL_THRESHOLD_BYTES: usize = 256 * 1024;
/// 交付物类工具的 spill 预览上限（Aider 路线：头 + 尾 + 中段关键行）。
pub const DELIVERABLE_SPILL_PREVIEW_BYTES: usize = 16 * 1024;
/// 交付物类工具未 spill 时的内联上限。
pub const DELIVERABLE_INLINE_MAX_BYTES: usize = 256 * 1024;

/// 内容即交付物的工具：报告正文就是这次调用的产出物，不是「可能用不上的 dump」。
fn is_deliverable_tool(name: &str) -> bool {
    name == SUBAGENT_TOOL
        || name == WAIT_SUBAGENT_TOOL
        || name == SEND_SUBAGENT_TOOL
        || name == RESUME_SUBAGENT_TOOL
}

/// 按工具名叠加预算覆盖（只放宽，不收紧）。对标 Claude Code 的
/// `_meta["anthropic/maxResultSizeChars"]`：全局阈值治帧体积，交付物单独开口子。
pub fn limits_for_tool(base: SideSpillLimits, tool_name: &str) -> SideSpillLimits {
    if !is_deliverable_tool(tool_name) {
        return base;
    }
    SideSpillLimits {
        spill_threshold_bytes: base
            .spill_threshold_bytes
            .max(DELIVERABLE_SPILL_THRESHOLD_BYTES),
        preview_bytes: base.preview_bytes.max(DELIVERABLE_SPILL_PREVIEW_BYTES),
        inline_max_bytes: base.inline_max_bytes.max(DELIVERABLE_INLINE_MAX_BYTES),
    }
}

pub fn post_process_tool_result(
    workspace: &Path,
    session_root: &str,
    call_id: &str,
    tool_name: &str,
    limits: SideSpillLimits,
    mut result: ToolInvocationResult,
) -> ToolInvocationResult {
    let full_bytes = result.output.len();
    result.output_bytes = full_bytes as u32;

    if full_bytes == 0 {
        return result;
    }

    let limits = limits_for_tool(limits, tool_name);

    // 所有 Kind 统一走 spill：`output` 同时进模型上下文与 run 事件流（UI），
    // 内联大正文会让单条 `ToolFinished` 帧过大，且全量重放时叠加越过客户端接收上限。
    // Page / Search / Locate 等原先内联的分支，超过 spill 阈值时改为落盘 + 短引用。
    apply_side_limits(
        workspace,
        session_root,
        call_id,
        limits,
        result,
        full_bytes,
        tool_name,
    )
}

fn apply_side_limits(
    workspace: &Path,
    session_root: &str,
    call_id: &str,
    limits: SideSpillLimits,
    mut result: ToolInvocationResult,
    full_bytes: usize,
    tool_name: &str,
) -> ToolInvocationResult {
    if full_bytes > limits.spill_threshold_bytes {
        let rel = spill_relative_path(session_root, call_id);
        let abs = workspace.join(&rel);
        let raw = std::mem::take(&mut result.output);
        let spill_body = format_spill_body(&raw);
        let on_disk_bytes = spill_body.len();
        if let Err(e) = spill_write(&abs, &spill_body) {
            warn!(tool = %tool_name, error = %e, "spill failed; falling back to inline truncate");
            result.output = truncate_output_with(raw, limits.inline_max_bytes);
            return result;
        }
        result.output_bytes = on_disk_bytes as u32;
        result.output =
            format_spill_reference(&rel, on_disk_bytes, &spill_body, limits.preview_bytes);
        return result;
    }
    if full_bytes > limits.inline_max_bytes {
        result.output = truncate_output_with(result.output, limits.inline_max_bytes);
    }
    result
}

fn spill_write(abs: &Path, body: &str) -> Result<(), AgentError> {
    if let Some(parent) = abs.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            AgentError::Other(format!("side spill mkdir {}: {e}", parent.display()))
        })?;
    }
    std::fs::write(abs, body)
        .map_err(|e| AgentError::Other(format!("side spill write {}: {e}", abs.display())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::SideSpillLimits;
    use tempfile::tempdir;

    #[test]
    fn side_spills_over_threshold() {
        let dir = tempdir().unwrap();
        let limits = SideSpillLimits {
            spill_threshold_bytes: 100,
            preview_bytes: 20,
            inline_max_bytes: 200,
        };
        let big = "x".repeat(150);
        let out = post_process_tool_result(
            dir.path(),
            "sess",
            "call1",
            "mcp:test:tool",
            limits,
            ToolInvocationResult {
                ok: true,
                output: big,
                output_bytes: 0,
            },
        );
        assert!(out.output.contains("side output persisted"));
        assert!(dir
            .path()
            .join(".laji/tool-results/sess/call1.json")
            .exists());
    }

    #[test]
    fn side_spill_pretty_json_on_disk() {
        let dir = tempdir().unwrap();
        let limits = SideSpillLimits {
            spill_threshold_bytes: 50,
            preview_bytes: 200,
            inline_max_bytes: 200,
        };
        let one_line = format!(r#"{{"k":"{}"}}"#, "v".repeat(80));
        let out = post_process_tool_result(
            dir.path(),
            "sess",
            "call2",
            "mcp:test:tool",
            limits,
            ToolInvocationResult {
                ok: true,
                output: one_line,
                output_bytes: 0,
            },
        );
        assert!(out.output.contains("side output persisted"));
        let path = dir.path().join(".laji/tool-results/sess/call2.json");
        let disk = std::fs::read_to_string(path).unwrap();
        assert!(disk.contains('\n'));
        assert!(disk.contains("\"k\""));
    }

    #[test]
    fn page_tool_also_spills_over_threshold() {
        let dir = tempdir().unwrap();
        let limits = SideSpillLimits {
            spill_threshold_bytes: 100,
            preview_bytes: 20,
            inline_max_bytes: 200,
        };
        let big = "y".repeat(150);
        let out = post_process_tool_result(
            dir.path(),
            "sess",
            "call3",
            "builtin:read_file",
            limits,
            ToolInvocationResult {
                ok: true,
                output: big,
                output_bytes: 0,
            },
        );
        assert!(out.output.contains("side output persisted"));
        assert!(dir
            .path()
            .join(".laji/tool-results/sess/call3.json")
            .exists());
    }

    #[test]
    fn small_output_stays_inline() {
        let dir = tempdir().unwrap();
        let limits = SideSpillLimits {
            spill_threshold_bytes: 100,
            preview_bytes: 20,
            inline_max_bytes: 200,
        };
        let out = post_process_tool_result(
            dir.path(),
            "sess",
            "call4",
            "builtin:read_file",
            limits,
            ToolInvocationResult {
                ok: true,
                output: "tiny".into(),
                output_bytes: 0,
            },
        );
        assert_eq!(out.output, "tiny");
    }

    fn tiny_limits() -> SideSpillLimits {
        SideSpillLimits {
            spill_threshold_bytes: 100,
            preview_bytes: 20,
            inline_max_bytes: 200,
        }
    }

    #[test]
    fn subagent_report_gets_deliverable_budget() {
        let dir = tempdir().unwrap();
        // 4KiB 远超全局阈值(100B)，但远低于交付物预算：报告应整段留在内联。
        let report = "r".repeat(4096);
        let out = post_process_tool_result(
            dir.path(),
            "sess",
            "call5",
            laji_tools::SUBAGENT_TOOL,
            tiny_limits(),
            ToolInvocationResult {
                ok: true,
                output: report.clone(),
                output_bytes: 0,
            },
        );
        assert_eq!(out.output, report, "子代理报告不应被压成预览");
        assert!(!dir
            .path()
            .join(".laji/tool-results/sess/call5.json")
            .exists());
    }

    #[test]
    fn same_output_from_mcp_still_spills() {
        let dir = tempdir().unwrap();
        // 同样的 4KiB，走 MCP 就必须落盘——覆盖只对交付物类生效。
        let out = post_process_tool_result(
            dir.path(),
            "sess",
            "call5b",
            "mcp:test:dump",
            tiny_limits(),
            ToolInvocationResult {
                ok: true,
                output: "r".repeat(4096),
                output_bytes: 0,
            },
        );
        assert!(out.output.contains("side output persisted"));
        assert!(dir
            .path()
            .join(".laji/tool-results/sess/call5b.json")
            .exists());
    }

    #[test]
    fn subagent_report_over_deliverable_budget_uses_head_tail_preview() {
        let dir = tempdir().unwrap();
        let report = "r".repeat(DELIVERABLE_SPILL_THRESHOLD_BYTES + 1024);
        let out = post_process_tool_result(
            dir.path(),
            "sess",
            "call6",
            laji_tools::WAIT_SUBAGENT_TOOL,
            tiny_limits(),
            ToolInvocationResult {
                ok: true,
                output: report,
                output_bytes: 0,
            },
        );
        assert!(out.output.contains("side output persisted"));
        // 交付物预览走头+尾，不再是纯头部。
        assert!(out.output.contains("head+tail preview"));
    }

    #[test]
    fn limits_for_tool_only_widens() {
        let base = SideSpillLimits {
            spill_threshold_bytes: 512 * 1024,
            preview_bytes: 64 * 1024,
            inline_max_bytes: 512 * 1024,
        };
        // 全局已经比交付物预算宽：不得被这个覆盖表反向收紧。
        let got = limits_for_tool(base, laji_tools::SUBAGENT_TOOL);
        assert_eq!(got.spill_threshold_bytes, 512 * 1024);
        assert_eq!(got.preview_bytes, 64 * 1024);
        assert_eq!(got.inline_max_bytes, 512 * 1024);
        // 非交付物工具原样返回。
        assert_eq!(limits_for_tool(base, "builtin:read_file"), base);
    }
}
