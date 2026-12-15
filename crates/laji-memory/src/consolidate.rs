//! 跨 session 记忆整合：去重、revoke 重复低置信条目。

use laji_core::{MemoryEntry, MemorySource};

use crate::conflict::detect_conflict;
use crate::tokenize::tokenize;

/// 返回应 revoke 的 entry id 列表（不删除历史）。
pub fn duplicate_ids_to_revoke(entries: &[MemoryEntry]) -> Vec<String> {
    let active: Vec<&MemoryEntry> = entries.iter().filter(|e| !e.revoked).collect();
    let mut revoke = Vec::new();
    for (i, a) in active.iter().enumerate() {
        for b in active.iter().skip(i + 1) {
            if similar(&a.content, &b.content) {
                let loser = pick_loser(a, b);
                if !revoke.contains(&loser.id) {
                    revoke.push(loser.id.clone());
                }
            }
        }
    }
    revoke
}

/// 是否满足 consolidate 时间/session gate。
pub fn should_consolidate(
    last_ms: i64,
    sessions_since: u32,
    now_ms: i64,
    interval_hours: u32,
    min_sessions: u32,
) -> bool {
    let hours = (now_ms - last_ms) / 3_600_000;
    hours >= interval_hours as i64 && sessions_since >= min_sessions
}

pub fn has_conflict(entries: &[MemoryEntry], new_content: &str) -> bool {
    detect_conflict(new_content, entries).is_some()
}

fn similar(a: &str, b: &str) -> bool {
    let ta = tokenize(a);
    let tb = tokenize(b);
    if ta.is_empty() || tb.is_empty() {
        return false;
    }
    let inter = ta.iter().filter(|t| tb.contains(t)).count();
    inter * 2 >= ta.len().min(tb.len())
}

fn pick_loser<'a>(a: &'a MemoryEntry, b: &'a MemoryEntry) -> &'a MemoryEntry {
    fn rank(s: MemorySource) -> u8 {
        match s {
            MemorySource::UserConfirmed | MemorySource::ToolResult => 0,
            MemorySource::UserSaid => 1,
            MemorySource::SessionDigest => 2,
            MemorySource::Inferred | MemorySource::Reconsolidation => 3,
        }
    }
    let ra = rank(a.source);
    let rb = rank(b.source);
    if ra != rb {
        return if ra > rb { a } else { b };
    }
    if a.confidence != b.confidence {
        return if a.confidence < b.confidence { a } else { b };
    }
    if a.created_at_ms <= b.created_at_ms {
        a
    } else {
        b
    }
}
