use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BeliefAction {
    Reinforce,
    Supersede,
    Fork,
    Defer,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BeliefRevision {
    pub action: BeliefAction,
    pub existing_id: Option<String>,
    pub reason: String,
}

/// 挂起在 belief defer 队列里的一条候选事实（等待裁决）。
///
/// 产生：仲裁器返回 `BeliefAction::Defer` —— 新内容与既有条目「范围相近但无法确定」，
/// 既不能自动强化也不能自动取代，于是挂起（`engine::retain_semantic` → `insert_belief_defer`）。
/// 消费：`MemoryEngine::{list_deferred_beliefs, resolve_deferred_belief}`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeferredBelief {
    pub id: String,
    pub workspace_id: String,
    /// 候选正文（单行，与 `RetainSemanticRequest::content` 同规则）。
    pub candidate_content: String,
    /// 与哪条既有条目相似 —— 采纳时要取代它；`None` = 当时没定位到具体条目。
    pub conflicts_with_id: Option<String>,
    /// 仲裁器给出的可读理由（进审计与 UI，回答「为什么没自动记住」）。
    pub reason: String,
    pub created_at_ms: i64,
}

/// 一条挂起项的裁决结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeferResolution {
    /// 采纳候选：写入语义层；`conflicts_with_id` 存在时先 revoke 旧条目（取代语义）。
    Accept,
    /// 维持既有条目：候选丢弃，只把队列项标记为已裁决。
    Dismiss,
}
