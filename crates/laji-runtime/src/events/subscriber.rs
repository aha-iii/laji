//! RunEvent **只读订阅**（Event Egress fan-out）：插件与审计扩展旁观流水，不能改写 seq。
//!
//! 与 Hook 区别：Subscriber 在 `RunEventWriter::emit` 之后异步收到副本，无法 Deny 或改 Loop 状态。

use std::sync::Arc;

use async_trait::async_trait;
use laji_protocol::v1::RunEvent;

/// 匹配 `RunEvent` payload 的简单模式（`tool.*` / `run.status` / `*`）。
#[derive(Debug, Clone)]
pub struct EventSubscription {
    pub plugin_id: String,
    pub patterns: Vec<String>,
}

impl EventSubscription {
    pub fn matches(&self, event: &RunEvent) -> bool {
        if self.patterns.iter().any(|p| p == "*") {
            return true;
        }
        let kind = event_payload_kind(event);
        self.patterns.iter().any(|p| pattern_matches(p, kind))
    }
}

fn event_payload_kind(event: &RunEvent) -> &'static str {
    use laji_protocol::v1::run_event::Payload;
    match event.payload.as_ref() {
        None => "unknown",
        Some(Payload::StatusChanged(_)) => "run.status",
        Some(Payload::ToolStarted(_)) => "tool.started",
        Some(Payload::ToolFinished(_)) => "tool.finished",
        Some(Payload::ToolOutputDelta(_)) => "tool.output_delta",
        Some(Payload::ApprovalRequested(_)) => "run.approval_requested",
        Some(Payload::Error(_)) => "run.error",
        Some(Payload::Metrics(_)) => "run.metrics",
        _ => "run.other",
    }
}

fn pattern_matches(pattern: &str, kind: &str) -> bool {
    if pattern.ends_with(".*") {
        let prefix = &pattern[..pattern.len() - 2];
        kind.starts_with(prefix)
    } else {
        pattern == kind
    }
}

#[async_trait]
pub trait RunEventSubscriber: Send + Sync {
    fn plugin_id(&self) -> &str;

    fn patterns(&self) -> &[String];

    /// 不得阻塞 Loop；实现内应快速处理或 spawn 后台任务。
    async fn on_event(&self, event: &RunEvent);
}

/// 内存注册表；daemon 启动时填充。
#[derive(Default)]
pub struct EventSubscriberRegistry {
    subscribers: Vec<Arc<dyn RunEventSubscriber>>,
}

impl EventSubscriberRegistry {
    pub fn register(&mut self, sub: Arc<dyn RunEventSubscriber>) {
        self.subscribers.push(sub);
    }

    pub async fn dispatch(&self, event: &RunEvent) {
        for sub in &self.subscribers {
            if sub
                .patterns()
                .iter()
                .any(|p| pattern_matches(p, event_payload_kind(event)) || p == "*")
            {
                sub.on_event(event).await;
            }
        }
    }
}
