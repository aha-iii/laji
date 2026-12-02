//! StreamRun 事件与终端流式输出的体积上限。
//!
//! 与 gRPC `max_*_message_length`、SQLite `run_events.payload_json` 对齐：
//! emit 前在 runtime 层截断，避免单帧撑爆客户端或持久化。

use serde::{Deserialize, Serialize};

/// 单条 RunEvent JSON 默认上限（字节）。
pub const DEFAULT_MAX_EVENT_BYTES: usize = 4 * 1024 * 1024;
/// `ToolOutputDelta` 单帧默认上限（字节）。
pub const DEFAULT_MAX_TERMINAL_DELTA_BYTES: usize = 64 * 1024;
/// `run_terminal` 单 tool call 流式累计默认上限（字节）。
pub const DEFAULT_MAX_TERMINAL_STREAM_BYTES: usize = 2 * 1024 * 1024;
/// `run_terminal` 单行读缓冲默认上限（字节）；超长行按 delta 上限切分。
pub const DEFAULT_MAX_TERMINAL_LINE_BYTES: usize = 64 * 1024;
/// 通用大 string 字段（assistant delta、plan 等）默认上限（字节）。
pub const DEFAULT_MAX_STRING_FIELD_BYTES: usize = 256 * 1024;
/// daemon / 客户端 gRPC 帧硬顶（字节）；应大于 [`DEFAULT_MAX_EVENT_BYTES`]。
pub const GRPC_MAX_MESSAGE_BYTES: usize = 16 * 1024 * 1024;
/// RunEvent payload 相对 gRPC 16MiB 帧硬顶保留的元数据余量（run_id / seq / timestamp 等）。
pub const GRPC_FRAME_HEADROOM_BYTES: usize = 64 * 1024;
/// StreamRun 发送前相对客户端 `max_receive_message_length` 的额外余量（字节），吸收 framing 差异。
pub const STREAM_SEND_MARGIN_BYTES: usize = 512 * 1024;

/// 单条 RunEvent payload 允许的最大 protobuf 线长（字节）；与 gRPC 16MiB 对齐。
pub fn grpc_max_payload_bytes() -> usize {
    GRPC_MAX_MESSAGE_BYTES.saturating_sub(GRPC_FRAME_HEADROOM_BYTES)
}

/// StreamRun 实际发送硬顶（字节）；低于 gRPC 16MiB，保证客户端不会收到 oversized frame。
pub fn stream_send_cap_bytes() -> usize {
    GRPC_MAX_MESSAGE_BYTES.saturating_sub(STREAM_SEND_MARGIN_BYTES)
}

const TRUNC_MARKER: &str =
    "\n\n[... stream truncated; narrow the request or use offset/limit ...]\n\n";

/// `[runtime.stream]`：StreamRun 与终端流式输出预算。
///
/// ```toml
/// [runtime.stream]
/// max_event_bytes = 4194304           # 单条 RunEvent JSON；0 = 默认 4MiB
/// max_terminal_delta_bytes = 65536    # 单次 ToolOutputDelta；0 = 64KiB
/// max_terminal_stream_bytes = 2097152 # run_terminal 单 call 流式累计；0 = 2MiB
/// max_terminal_line_bytes = 65536     # 单行读缓冲；0 = 64KiB
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct StreamSection {
    /// 单条 RunEvent 序列化 JSON 上限（字节）。0 = [`DEFAULT_MAX_EVENT_BYTES`]。
    pub max_event_bytes: u32,
    /// `run_terminal` 单次 `ToolOutputDelta` 上限（字节）。0 = [`DEFAULT_MAX_TERMINAL_DELTA_BYTES`]。
    pub max_terminal_delta_bytes: u32,
    /// `run_terminal` 单 tool call 流式输出累计上限（字节）。0 = [`DEFAULT_MAX_TERMINAL_STREAM_BYTES`]。
    pub max_terminal_stream_bytes: u32,
    /// `run_terminal` 单行读缓冲上限（字节）。0 = [`DEFAULT_MAX_TERMINAL_LINE_BYTES`]。
    pub max_terminal_line_bytes: u32,
}

impl Default for StreamSection {
    fn default() -> Self {
        Self {
            max_event_bytes: 0,
            max_terminal_delta_bytes: 0,
            max_terminal_stream_bytes: 0,
            max_terminal_line_bytes: 0,
        }
    }
}

/// 解析后的运行时上限（字节）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StreamLimits {
    pub max_event_bytes: usize,
    pub max_terminal_delta_bytes: usize,
    pub max_terminal_stream_bytes: usize,
    pub max_terminal_line_bytes: usize,
    pub max_string_field_bytes: usize,
}

impl StreamLimits {
    pub fn from_section(section: &StreamSection) -> Self {
        let max_event_bytes =
            resolve(section.max_event_bytes, DEFAULT_MAX_EVENT_BYTES).min(grpc_max_payload_bytes());
        Self {
            max_event_bytes,
            max_terminal_delta_bytes: resolve(
                section.max_terminal_delta_bytes,
                DEFAULT_MAX_TERMINAL_DELTA_BYTES,
            ),
            max_terminal_stream_bytes: resolve(
                section.max_terminal_stream_bytes,
                DEFAULT_MAX_TERMINAL_STREAM_BYTES,
            ),
            max_terminal_line_bytes: resolve(
                section.max_terminal_line_bytes,
                DEFAULT_MAX_TERMINAL_LINE_BYTES,
            ),
            max_string_field_bytes: DEFAULT_MAX_STRING_FIELD_BYTES,
        }
    }

    pub fn default_limits() -> Self {
        Self::from_section(&StreamSection::default())
    }
}

fn resolve(raw: u32, default: usize) -> usize {
    if raw == 0 {
        default
    } else {
        raw as usize
    }
}

/// 保头尾截断；`max_bytes` 过小时退化为仅保留头部。
pub fn truncate_middle(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    if max_bytes <= TRUNC_MARKER.len() + 32 {
        return s.chars().take(max_bytes).collect();
    }
    let budget = max_bytes - TRUNC_MARKER.len();
    let head = budget / 2;
    let tail = budget - head;
    let head_end = floor_char_boundary(s, head);
    let tail_start = ceil_char_boundary(s, s.len().saturating_sub(tail));
    if tail_start <= head_end {
        return format!("{}{}", &s[..head_end.min(s.len())], TRUNC_MARKER);
    }
    format!("{}{}{}", &s[..head_end], TRUNC_MARKER, &s[tail_start..])
}

/// 按 UTF-8 字符边界切分为不超过 `max_chunk_bytes` 的片段。
pub fn split_text_chunks(text: &str, max_chunk_bytes: usize) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    let cap = max_chunk_bytes.max(1);
    let mut out = Vec::new();
    let mut rest = text;
    while !rest.is_empty() {
        if rest.len() <= cap {
            out.push(rest.to_string());
            break;
        }
        let end = floor_char_boundary(rest, cap).max(1);
        out.push(rest[..end].to_string());
        rest = &rest[end..];
    }
    out
}

fn floor_char_boundary(s: &str, mut i: usize) -> usize {
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn ceil_char_boundary(s: &str, mut i: usize) -> usize {
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_long_line_into_chunks() {
        let line = "x".repeat(200_000);
        let chunks = split_text_chunks(&line, 64 * 1024);
        assert!(chunks.len() >= 3);
        assert!(chunks.iter().all(|c| c.len() <= 64 * 1024));
        assert_eq!(chunks.concat(), line);
    }

    #[test]
    fn truncate_middle_preserves_ends() {
        let s = format!("HEAD{}TAIL", "m".repeat(10_000));
        let t = truncate_middle(&s, 500);
        assert!(t.starts_with("HEAD"));
        assert!(t.ends_with("TAIL"));
        assert!(t.len() <= 500);
    }
}
