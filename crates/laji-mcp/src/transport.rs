//! 传输抽象：[`McpClient`](crate::client::McpClient) 只关心「发出一行 JSON」与「收到一行 JSON」，
//! 分帧 / 进程 / HTTP 细节都在 [`McpTransport`] 实现里。
//!
//! | 实现 | 位置 | 说明 |
//! |------|------|------|
//! | [`StreamTransport`] | 本模块 | 任意 `AsyncRead + AsyncWrite` 对，换行分帧（stdio 子进程、测试用 duplex） |
//! | `HttpTransport` | [`crate::http`] | MCP 2025-03-26 Streamable HTTP：POST 请求，响应 JSON 或 SSE，可选 GET 长连接 |
//!
//! 入站消息统一经 `mpsc::Receiver<String>` 交给 client 的读任务；通道关闭 = 传输结束。

use std::sync::Arc;

use async_trait::async_trait;
use futures::{SinkExt, StreamExt};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, Mutex};
use tokio_util::codec::{FramedRead, FramedWrite, LinesCodec};
use tracing::{debug, warn};

use crate::client::{McpError, MAX_FRAME_BYTES};

/// 入站通道容量：server 突发通知（进度 / 日志）时给 client 读任务一点缓冲；满了 `send` 会等待。
pub const INCOMING_CHANNEL_CAPACITY: usize = 256;

#[async_trait]
pub trait McpTransport: Send + Sync {
    /// 发送一条已序列化的 JSON-RPC 消息（单行，不含换行）。
    async fn send(&self, message: String) -> Result<(), McpError>;
    /// 握手（`notifications/initialized`）完成后由 client 调用一次；HTTP 传输在此启动 GET 长连接。
    async fn initialized(&self) {}
    /// 主动关闭；之后入站通道应尽快结束。幂等。
    fn close(&self);
}

/// 字节流传输：读端按行拆帧推入通道，写端按行发送。
pub struct StreamTransport {
    writer: Mutex<FramedWrite<Box<dyn AsyncWrite + Send + Unpin>, LinesCodec>>,
    reader: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl StreamTransport {
    /// 返回传输句柄与入站通道。`server_name` 只用于日志。
    pub fn new<R, W>(
        server_name: &str,
        reader: R,
        writer: W,
    ) -> (Arc<dyn McpTransport>, mpsc::Receiver<String>)
    where
        R: AsyncRead + Send + Unpin + 'static,
        W: AsyncWrite + Send + Unpin + 'static,
    {
        let (tx, rx) = mpsc::channel(INCOMING_CHANNEL_CAPACITY);
        let name = server_name.to_string();
        let handle = tokio::spawn(async move {
            let mut frames =
                FramedRead::new(reader, LinesCodec::new_with_max_length(MAX_FRAME_BYTES));
            while let Some(frame) = frames.next().await {
                match frame {
                    Ok(line) => {
                        if tx.send(line).await.is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        warn!(server = %name, error = %e, "mcp read error; closing");
                        break;
                    }
                }
            }
            debug!(server = %name, "mcp stream transport ended");
        });
        let t = Arc::new(Self {
            writer: Mutex::new(FramedWrite::new(
                Box::new(writer) as Box<dyn AsyncWrite + Send + Unpin>,
                LinesCodec::new_with_max_length(MAX_FRAME_BYTES),
            )),
            reader: Mutex::new(Some(handle)),
        });
        (t, rx)
    }
}

#[async_trait]
impl McpTransport for StreamTransport {
    async fn send(&self, message: String) -> Result<(), McpError> {
        if message.contains('\n') {
            // serde_json 不会输出裸换行，这里是最后一道防线：换行会破坏帧边界。
            return Err(McpError::Protocol("message contains newline".into()));
        }
        self.writer
            .lock()
            .await
            .send(message)
            .await
            .map_err(|e| McpError::Transport(e.to_string()))
    }

    fn close(&self) {
        if let Ok(mut guard) = self.reader.try_lock() {
            if let Some(h) = guard.take() {
                h.abort();
            }
        }
    }
}

impl Drop for StreamTransport {
    fn drop(&mut self) {
        if let Some(h) = self.reader.get_mut().take() {
            h.abort();
        }
    }
}
