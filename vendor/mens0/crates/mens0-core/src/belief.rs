use mens0_contract::{BeliefAction, BeliefRevision, SemanticEntry};

/// 预测误差：新内容与已有 semantic 比对。
pub fn revise_belief(new_content: &str, active: &[SemanticEntry]) -> BeliefRevision {
    let n = new_content.trim().to_ascii_lowercase();
    for e in active {
        if e.revoked {
            continue;
        }
        let old = e.content.trim().to_ascii_lowercase();
        if old == n {
            return BeliefRevision {
                action: BeliefAction::Reinforce,
                existing_id: Some(e.id.clone()),
                reason: "duplicate content".into(),
            };
        }
        if contradicts(&old, &n) {
            return BeliefRevision {
                action: BeliefAction::Supersede,
                existing_id: Some(e.id.clone()),
                reason: "explicit contradiction markers".into(),
            };
        }
        if similar_scope(&old, &n) && !old.is_empty() {
            return BeliefRevision {
                action: BeliefAction::Defer,
                existing_id: Some(e.id.clone()),
                reason: "similar scope; defer until reconsolidation or confirm".into(),
            };
        }
    }
    BeliefRevision {
        action: BeliefAction::Fork,
        existing_id: None,
        reason: "new fact".into(),
    }
}

fn contradicts(a: &str, b: &str) -> bool {
    [("always ", "never "), ("must ", "must not "), ("enable ", "disable ")]
        .iter()
        .any(|(yes, no)| {
            let opposite = |positive: &str, negative: &str| {
                positive.strip_prefix(yes).zip(negative.strip_prefix(no))
                    .is_some_and(|(a, b)| !a.is_empty() && a == b)
            };
            opposite(a, b) || opposite(b, a)
        })
}

fn similar_scope(a: &str, b: &str) -> bool {
    let keys = ["cargo", "wsl", "pnpm", "npm", "docker", "postgres"];
    keys.iter().any(|k| a.contains(k) && b.contains(k))
}
