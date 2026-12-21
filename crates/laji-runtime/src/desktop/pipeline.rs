//! Pump network chunks while the serial native driver is acknowledging a write.
//! Only the consumer owns the sink. Dropping the batch cancels the reader too.
use laji_core::{AgentResult, ModelChunk, ModelStream};
use futures::StreamExt;
use tokio::{sync::mpsc, task::JoinHandle};

pub(super) struct Pending {
    rx: mpsc::Receiver<AgentResult<ModelChunk>>,
    reader: JoinHandle<()>,
}

impl Pending {
    pub(super) fn new(mut stream: ModelStream) -> Self {
        let (tx, rx) = mpsc::channel(8);
        let reader = tokio::spawn(async move {
            while let Some(chunk) = stream.next().await {
                let end = matches!(chunk, Err(_) | Ok(ModelChunk::Done { .. }));
                if tx.send(chunk).await.is_err() || end { break; }
            }
        });
        Self { rx, reader }
    }

    pub(super) async fn recv(&mut self) -> Option<AgentResult<ModelChunk>> {
        self.rx.recv().await
    }
}

impl Drop for Pending {
    fn drop(&mut self) { self.reader.abort(); }
}
