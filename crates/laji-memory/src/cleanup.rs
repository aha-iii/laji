//! 存量记忆清洗：把「不该留在语义记忆里的条目」分类出来，供 CLI dry-run / revoke 使用。
//!
//! 背景：2026-10 之前 Run 终态会把末条助手原文写成 `SessionDigest` 语义条目，其中大量是
//! 预算 / 故障收尾桩。实测某工作区 67 条导出里 24 条是 `(stopped: wall clock budget …)`，
//! 3 条是纯数字。写入侧已切断（见 `docs/design/memory-architecture-review.md` §4），
//! 存量需要一次性清理。
//!
//! 设计约束：
//!
//! 1. **只分类，不落库**。`revoke` 由调用方执行；dry-run 与实际执行走同一条分类路径，
//!    否则「先看清单」与「真动手」会给出不同结果。
//! 2. **判定必须可打印**。每条都带 `reason`，CLI 原样输出，用户能自己复核。
//! 3. **默认保守**。只有明确是噪声 / 被更新摘要取代的条目才算必删；「内容完整的会话摘要」
//!    默认保留，需要 `include_kept_digest` 显式打开。

use laji_core::{MemoryEntry, MemorySource};

use crate::admission::{AdmissionPolicy, CandidateKind, MemoryCandidate};

/// 单条条目的清洗判定。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CleanupVerdict {
    /// 运行噪声 / 纯数字 / 过短 / 截断半句：必删。
    Noise,
    /// 同一会话的旧摘要（同一 `Session "<title>":` 前缀只留最新一条）：必删。
    SupersededDigest,
    /// 会话摘要但内容完整：默认保留。
    DigestKept,
    /// 用户确认 / 工具 grounding / 用户原话：保留。
    Keep,
}

impl CleanupVerdict {
    /// 稳定标识，CLI 与统计共用。
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Noise => "noise",
            Self::SupersededDigest => "superseded_digest",
            Self::DigestKept => "digest_kept",
            Self::Keep => "keep",
        }
    }

    /// 是否为默认必删。
    pub fn is_revoke(self) -> bool {
        matches!(self, Self::Noise | Self::SupersededDigest)
    }
}

/// 分类结果的一条。
#[derive(Debug, Clone)]
pub struct CleanupItem<'a> {
    pub entry: &'a MemoryEntry,
    pub verdict: CleanupVerdict,
    /// 人类可读理由，CLI 原样打印。
    pub reason: String,
}

/// 一次清洗计划。
#[derive(Debug, Clone)]
pub struct CleanupPlan<'a> {
    pub items: Vec<CleanupItem<'a>>,
}

impl CleanupPlan<'_> {
    /// 实际要撤销的条目 id。`include_kept_digest` 为 true 时连「内容完整的会话摘要」一起撤。
    pub fn revoke_ids(&self, include_kept_digest: bool) -> Vec<String> {
        self.items
            .iter()
            .filter(|i| {
                i.verdict.is_revoke()
                    || (include_kept_digest && i.verdict == CleanupVerdict::DigestKept)
            })
            .map(|i| i.entry.id.clone())
            .collect()
    }

    /// `(verdict, count)`，顺序固定，便于 CLI 汇总与测试断言。
    pub fn counts(&self) -> [(CleanupVerdict, usize); 4] {
        let mut out = [
            (CleanupVerdict::Noise, 0usize),
            (CleanupVerdict::SupersededDigest, 0),
            (CleanupVerdict::DigestKept, 0),
            (CleanupVerdict::Keep, 0),
        ];
        for item in &self.items {
            for slot in out.iter_mut() {
                if slot.0 == item.verdict {
                    slot.1 += 1;
                }
            }
        }
        out
    }
}

/// 会话摘要条目的标题（`Session "<title>": …`）。
///
/// 只解析这一个形状：它是旧 `session_digest_note` 的固定前缀，解析不到就当作「无标题」，
/// 不参与按标题去重。
pub fn digest_title(content: &str) -> Option<&str> {
    let rest = content.trim().strip_prefix("Session \"")?;
    let end = rest.find("\":")?;
    let title = rest[..end].trim();
    (!title.is_empty()).then_some(title)
}

/// 摘要正文（`Session "…":` 之后的部分）；非摘要形状返回 `None`。
pub fn digest_body(content: &str) -> Option<&str> {
    let rest = content.trim().strip_prefix("Session \"")?;
    let end = rest.find("\":")?;
    Some(rest[end + 2..].trim_start_matches([' ', ';']).trim())
}

/// 摘要正文的最短长度。
///
/// spec §4.2 的「过短」指的是**正文**，不是整行：`Session "1+1=?": 2` 的整行足够长，
/// 但正文只有一个数字，没有任何可复用信息。
const MIN_DIGEST_BODY_CHARS: usize = 12;

/// 分类一批条目。
pub fn plan_cleanup(entries: &[MemoryEntry]) -> CleanupPlan<'_> {
    let policy = AdmissionPolicy::default();
    // 同一标题只留 `created_at_ms` 最大的一条；并列时保留列表里靠后的（更晚写入）。
    let mut newest_by_title: std::collections::HashMap<&str, i64> =
        std::collections::HashMap::new();
    for entry in entries {
        let Some(title) = digest_title(&entry.content) else {
            continue;
        };
        let slot = newest_by_title.entry(title).or_insert(entry.created_at_ms);
        *slot = (*slot).max(entry.created_at_ms);
    }

    let items = entries
        .iter()
        .map(|entry| {
            // 摘要**形状**（`Session "…":`）比 source 可靠：历史导入会把同一行洗成
            // `user_confirmed`，噪声因此被钉进 pinned 区（实测 36 条里大部分是这种）。
            let is_digest = digest_title(&entry.content).is_some();
            // 摘要行用严格口径（含最短长度）；普通事实用宽松口径：
            // 短句是合法的用户偏好（如「用中文回答」），不能被最短长度规则误伤。
            let candidate = MemoryCandidate {
                content: entry.content.as_str(),
                source: entry.source,
                kind: if is_digest {
                    CandidateKind::Semantic
                } else {
                    CandidateKind::EpisodicDigest
                },
            };
            let (verdict, reason) = match policy.evaluate_content_only(&candidate) {
                crate::admission::Admission::Reject { rule, reason } => (
                    CleanupVerdict::Noise,
                    format!("命中准入规则 `{rule}`：{reason}"),
                ),
                crate::admission::Admission::Allow => {
                    if !is_digest {
                        (
                            CleanupVerdict::Keep,
                            format!("来源 `{}` 且非摘要形状：保留", entry.source.as_str()),
                        )
                    } else if digest_body(&entry.content)
                        .is_some_and(|body| body.chars().count() < MIN_DIGEST_BODY_CHARS)
                    {
                        (
                            CleanupVerdict::Noise,
                            format!("摘要正文不足 {MIN_DIGEST_BODY_CHARS} 字"),
                        )
                    } else if digest_title(&entry.content).is_some_and(|title| {
                        newest_by_title
                            .get(title)
                            .is_some_and(|newest| *newest > entry.created_at_ms)
                    }) {
                        (
                            CleanupVerdict::SupersededDigest,
                            "同一会话已有更新的摘要，只保留最新一条".to_string(),
                        )
                    } else {
                        (
                            CleanupVerdict::DigestKept,
                            "会话摘要（内容完整）；默认保留，必要时用 --all-digest 一并撤销"
                                .to_string(),
                        )
                    }
                }
            };
            CleanupItem {
                entry,
                verdict,
                reason,
            }
        })
        .collect();

    CleanupPlan { items }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, content: &str, source: MemorySource, created_at_ms: i64) -> MemoryEntry {
        MemoryEntry {
            id: id.into(),
            workspace_id: "/ws".into(),
            content: content.into(),
            source,
            confidence: source.default_confidence(),
            created_at_ms,
            supersedes: None,
            revoked: false,
            tool_name: None,
            tool_call_id: None,
        }
    }

    fn verdict_of(plan: &CleanupPlan<'_>, id: &str) -> CleanupVerdict {
        plan.items
            .iter()
            .find(|i| i.entry.id == id)
            .unwrap_or_else(|| panic!("no item {id}"))
            .verdict
    }

    #[test]
    fn parses_digest_title() {
        assert_eq!(
            digest_title("Session \"修复登录态\": 只改了一处…"),
            Some("修复登录态")
        );
        assert_eq!(digest_title("用户偏好用中文"), None);
    }

    #[test]
    fn classifies_noise_superseded_and_kept() {
        let entries = vec![
            entry(
                "n1",
                "Session \"1+1=?\": (stopped: wall clock budget of 1000s reached)",
                MemorySource::SessionDigest,
                100,
            ),
            entry(
                "d_old",
                "Session \"修复登录态\": 旧一轮的完整结论描述，根因是读闸熔断",
                MemorySource::SessionDigest,
                200,
            ),
            entry(
                "d_new",
                "Session \"修复登录态\": 新一轮的完整结论描述，根因是读闸熔断已修",
                MemorySource::SessionDigest,
                300,
            ),
            entry(
                "u1",
                "项目用 WSL 跑 cargo test",
                MemorySource::UserConfirmed,
                400,
            ),
        ];
        let plan = plan_cleanup(&entries);
        assert_eq!(verdict_of(&plan, "n1"), CleanupVerdict::Noise);
        assert_eq!(verdict_of(&plan, "d_old"), CleanupVerdict::SupersededDigest);
        assert_eq!(verdict_of(&plan, "d_new"), CleanupVerdict::DigestKept);
        assert_eq!(verdict_of(&plan, "u1"), CleanupVerdict::Keep);

        let ids = plan.revoke_ids(false);
        assert!(ids.contains(&"n1".to_string()));
        assert!(ids.contains(&"d_old".to_string()));
        assert!(!ids.contains(&"u1".to_string()));
        assert!(!ids.contains(&"d_new".to_string()));

        let all = plan.revoke_ids(true);
        assert!(all.contains(&"d_new".to_string()));
        assert!(!all.contains(&"u1".to_string()));
    }

    #[test]
    fn short_digest_body_is_noise() {
        // spec §4.2：过短指的是正文。`Session "1+1=?": 2` 整行很长，但正文没信息。
        let entries = vec![
            entry(
                "d1",
                "Session \"1+1=?\": 2",
                MemorySource::UserConfirmed,
                10,
            ),
            entry(
                "d2",
                "Session \"部署方式\": 在 WSL 里跑 cargo，Windows 侧没有工具链",
                MemorySource::SessionDigest,
                20,
            ),
        ];
        assert_eq!(digest_body("Session \"x\": 2"), Some("2"));
        let plan = plan_cleanup(&entries);
        assert_eq!(verdict_of(&plan, "d1"), CleanupVerdict::Noise);
        assert_eq!(verdict_of(&plan, "d2"), CleanupVerdict::DigestKept);
    }

    #[test]
    fn sees_through_laundered_user_confirmed_noise() {
        // 回归：`sync_workspace` 的导入会把摘要行洗成 UserConfirmed（1.0）→ 钉进 pinned 区。
        // 清洗必须看**内容**，不能因为 source 是 user_confirmed 就放过。
        let entries = vec![
            entry(
                "l1",
                "Session \"1+1=?\": (stopped: wall clock budget of 1000s reached)",
                MemorySource::UserConfirmed,
                100,
            ),
            entry("l2", "用中文回答我", MemorySource::UserConfirmed, 200),
        ];
        let plan = plan_cleanup(&entries);
        assert_eq!(verdict_of(&plan, "l1"), CleanupVerdict::Noise);
        // 短句用户偏好不能被最短长度规则误伤。
        assert_eq!(verdict_of(&plan, "l2"), CleanupVerdict::Keep);
    }

    #[test]
    fn counts_are_stable_and_complete() {
        let entries = vec![
            entry("a", "2", MemorySource::SessionDigest, 1),
            entry("b", "会话结论完整的一句话描述", MemorySource::UserSaid, 2),
        ];
        let counts = plan_cleanup(&entries).counts();
        assert_eq!(counts.iter().map(|(_, n)| n).sum::<usize>(), 2);
        assert_eq!(counts[0], (CleanupVerdict::Noise, 1));
        assert_eq!(counts[3], (CleanupVerdict::Keep, 1));
    }
}
