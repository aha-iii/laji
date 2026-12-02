//! 人机审批登记表（Command Ingress 的 Approve 落地）。
//!
//! Loop 在 `RequireApproval` 时 `register` 并 `await` 票据；gRPC `ApproveTool` 经
//! [`super::RunControlPlane`] 调用 `resolve`。每个 `(run_id, call_id)` 只允许一个等待者。

use std::collections::HashMap;
use std::sync::Arc;

use laji_core::ApprovalDecision;
use tokio::sync::{oneshot, RwLock};

/// 与 [`ApprovalDecision`] 同义；保留别名以减少 Loop / 测试迁移噪音。
pub type Decision = ApprovalDecision;

/// 等待方持有的票据；`await` 得到用户决定（`None` = 登记被移除，按拒绝处理）。
pub struct ApprovalTicket {
    rx: oneshot::Receiver<ApprovalDecision>,
}

impl ApprovalTicket {
    pub async fn decision(self) -> Option<ApprovalDecision> {
        self.rx.await.ok()
    }
}

type PendingMap = HashMap<(String, String), oneshot::Sender<ApprovalDecision>>;

#[derive(Clone, Default)]
pub struct ApprovalRegistry {
    pending: Arc<RwLock<PendingMap>>,
}

impl ApprovalRegistry {
    pub async fn register(&self, run_id: &str, call_id: &str) -> ApprovalTicket {
        let (tx, rx) = oneshot::channel();
        self.pending
            .write()
            .await
            .insert((run_id.to_string(), call_id.to_string()), tx);
        ApprovalTicket { rx }
    }

    pub async fn resolve(&self, run_id: &str, call_id: &str, decision: ApprovalDecision) -> bool {
        let tx = self
            .pending
            .write()
            .await
            .remove(&(run_id.to_string(), call_id.to_string()));
        match tx {
            Some(tx) => tx.send(decision).is_ok(),
            None => false,
        }
    }

    pub async fn forget(&self, run_id: &str, call_id: &str) {
        self.pending
            .write()
            .await
            .remove(&(run_id.to_string(), call_id.to_string()));
    }

    pub async fn forget_run(&self, run_id: &str) {
        self.pending.write().await.retain(|(r, _), _| r != run_id);
    }

    /// 策略收紧（切到只读 / Plan）时把所有挂起票据按拒绝收尾。
    ///
    /// 返回被拒绝的票据数。等待方按 `Deny` 走既有的「被拒 → 回灌模型」分支，
    /// 不会卡到审批超时。
    pub async fn deny_all(&self, run_id: &str) -> usize {
        let mut pending = self.pending.write().await;
        let keys: Vec<(String, String)> = pending
            .keys()
            .filter(|(r, _)| r == run_id)
            .cloned()
            .collect();
        let n = keys.len();
        for key in keys {
            if let Some(tx) = pending.remove(&key) {
                let _ = tx.send(ApprovalDecision::Deny);
            }
        }
        n
    }

    pub async fn pending_for(&self, run_id: &str) -> Vec<String> {
        self.pending
            .read()
            .await
            .keys()
            .filter(|(r, _)| r == run_id)
            .map(|(_, c)| c.clone())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn resolve_delivers_decision_once() {
        let reg = ApprovalRegistry::default();
        let ticket = reg.register("r", "c").await;
        assert!(reg.resolve("r", "c", ApprovalDecision::Approve).await);
        assert!(!reg.resolve("r", "c", ApprovalDecision::Approve).await);
        assert_eq!(ticket.decision().await, Some(ApprovalDecision::Approve));
    }

    #[test]
    fn decision_from_request() {
        assert_eq!(
            ApprovalDecision::from_request(false, "x", "", "", false),
            ApprovalDecision::Deny
        );
        assert_eq!(
            ApprovalDecision::from_request(true, "## Plan\n1. a", "", "", false),
            ApprovalDecision::Edit {
                plan: "## Plan\n1. a".into()
            }
        );
    }
}
