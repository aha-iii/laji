//! 用户画像归纳：把「用户确认过的**跨项目**偏好」从项目记忆升格到全局命名空间。
//!
//! 为什么需要这一层：`__global__` 命名空间与 `<data>/memory.md` 一直存在，也参与注入
//! （`list_for_workspace` 合并 global 与 project），但除了 `laji memory edit --global`
//! 手写之外**没有任何写入者**——跨项目偏好实际上无处沉淀
//! （见 `docs/design/memory-architecture-review.md` §3.1）。
//!
//! 设计取舍：
//!
//! 1. **只升格用户确认过的条目**（`UserConfirmed`）。自动抽取的 `UserSaid` / `Inferred`
//!    属于项目上下文，升格到全局会在别的仓库里变成噪声。
//! 2. **保守的特征判定**：必须同时「命中跨项目偏好特征」且「不含项目局部标识」（路径、
//!    扩展名）。假阴性（没升格）是可接受的；假阳性（把某仓库的事实写进全局）不可接受。
//! 3. **只做计划，不落库**：dry-run 与自动归纳共用同一套判定，CLI 可以原样打印理由。
//! 4. 自动归纳默认关闭（`[memory].profile_enabled = false`）：写全局命名空间影响所有项目，
//!    必须用户显式开启；手动路径是 `laji memory profile --apply`。

use laji_core::{MemoryEntry, MemorySource, GLOBAL_WORKSPACE_ID};

/// 单条条目的升格判定。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProfileVerdict {
    /// 升格为全局（跨项目）记忆。
    Promote,
    /// 留在项目命名空间。
    Kept,
}

impl ProfileVerdict {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Promote => "promote",
            Self::Kept => "kept",
        }
    }
}

/// 分类结果的一条。
#[derive(Debug, Clone)]
pub struct ProfileItem<'a> {
    pub entry: &'a MemoryEntry,
    pub verdict: ProfileVerdict,
    /// 人类可读理由，CLI 原样打印。
    pub reason: String,
}

/// 一次归纳计划。
#[derive(Debug, Clone)]
pub struct ProfilePlan<'a> {
    pub items: Vec<ProfileItem<'a>>,
}

impl ProfilePlan<'_> {
    /// 要升格的条目 id（按新近度降序，受 `limit` 约束）。
    pub fn promote_ids(&self) -> Vec<String> {
        let mut items: Vec<&ProfileItem<'_>> = self
            .items
            .iter()
            .filter(|i| i.verdict == ProfileVerdict::Promote)
            .collect();
        items.sort_by(|a, b| b.entry.created_at_ms.cmp(&a.entry.created_at_ms));
        items.into_iter().map(|i| i.entry.id.clone()).collect()
    }

    pub fn counts(&self) -> (usize, usize) {
        let promote = self
            .items
            .iter()
            .filter(|i| i.verdict == ProfileVerdict::Promote)
            .count();
        (promote, self.items.len() - promote)
    }
}

/// 跨项目偏好特征：用户在对「助手/流程本身」提要求，而不是在讲某个仓库的事实。
const PREFERENCE_MARKERS: &[&str] = &[
    "回答",
    "回复",
    "语言",
    "中文",
    "英文",
    "简述",
    "尽量",
    "以后都",
    "不要",
    "提交信息",
    "commit message",
    "命名",
    "风格",
    "口吻",
    "语气",
    "reply ",
    "answer",
    "language",
    "prefer ",
    "always ",
    "never ",
    "from now on",
    "naming",
    "style",
    "tone",
];

/// 项目局部标识：命中说明这条是某个仓库的事实，升格到全局会污染别的项目。
const PROJECT_LOCAL_MARKERS: &[&str] = &[
    ".rs", ".ts", ".tsx", ".py", ".toml", ".sql", "/", "\\", "crates/", "src/",
];

/// 分类一批项目条目，产出升格计划。
pub fn plan_profile(entries: &[MemoryEntry], limit: usize) -> ProfilePlan<'_> {
    let mut items: Vec<ProfileItem<'_>> = entries
        .iter()
        .map(|entry| {
            let (verdict, reason) = classify(entry);
            ProfileItem {
                entry,
                verdict,
                reason,
            }
        })
        .collect();

    // 只保留 `limit` 条升格（新近优先），其余降级为保留并说明原因。
    let mut promoted: Vec<usize> = items
        .iter()
        .enumerate()
        .filter(|(_, i)| i.verdict == ProfileVerdict::Promote)
        .map(|(idx, _)| idx)
        .collect();
    if promoted.len() > limit {
        promoted.sort_by(|a, b| {
            items[*b]
                .entry
                .created_at_ms
                .cmp(&items[*a].entry.created_at_ms)
        });
        for idx in promoted.into_iter().skip(limit) {
            items[idx].verdict = ProfileVerdict::Kept;
            items[idx].reason = format!("超出单次归纳上限（{limit} 条），保留待下次");
        }
    }

    ProfilePlan { items }
}

fn classify(entry: &MemoryEntry) -> (ProfileVerdict, String) {
    if entry.source != MemorySource::UserConfirmed {
        return (
            ProfileVerdict::Kept,
            format!("来源 `{}`：非用户确认，不升格", entry.source.as_str()),
        );
    }
    if entry.workspace_id == GLOBAL_WORKSPACE_ID {
        return (ProfileVerdict::Kept, "已在全局命名空间".to_string());
    }
    let lower = entry.content.to_ascii_lowercase();
    if let Some(marker) = PROJECT_LOCAL_MARKERS
        .iter()
        .find(|m| entry.content.contains(**m) || lower.contains(*m))
    {
        return (
            ProfileVerdict::Kept,
            format!("含项目局部标识 `{marker}`：属项目事实"),
        );
    }
    match PREFERENCE_MARKERS
        .iter()
        .find(|m| entry.content.contains(**m) || lower.contains(*m))
    {
        Some(marker) => (
            ProfileVerdict::Promote,
            format!("命中跨项目偏好特征 `{marker}`"),
        ),
        None => (
            ProfileVerdict::Kept,
            "无跨项目偏好特征（不是关于助手行为的要求）".to_string(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(
        id: &str,
        content: &str,
        source: MemorySource,
        workspace: &str,
        ts: i64,
    ) -> MemoryEntry {
        MemoryEntry {
            id: id.into(),
            workspace_id: workspace.into(),
            content: content.into(),
            source,
            confidence: source.default_confidence(),
            created_at_ms: ts,
            supersedes: None,
            revoked: false,
            tool_name: None,
            tool_call_id: None,
        }
    }

    #[test]
    fn promotes_cross_project_preference() {
        let entries = vec![entry(
            "p1",
            "回答时请用简体中文，并尽量给结论先行",
            MemorySource::UserConfirmed,
            "/ws/a",
            1,
        )];
        let plan = plan_profile(&entries, 20);
        assert_eq!(plan.counts(), (1, 0));
        assert_eq!(plan.promote_ids(), vec!["p1".to_string()]);
    }

    #[test]
    fn keeps_project_local_facts() {
        let entries = vec![
            entry(
                "l1",
                "回答风格参考 crates/laji-context/src/lib.rs",
                MemorySource::UserConfirmed,
                "/ws/a",
                1,
            ),
            entry(
                "l2",
                "cargo 测试必须在 WSL 里跑",
                MemorySource::UserConfirmed,
                "/ws/a",
                2,
            ),
        ];
        let plan = plan_profile(&entries, 20);
        assert_eq!(plan.counts(), (0, 2));
        assert!(plan.promote_ids().is_empty());
        for item in &plan.items {
            assert!(!item.reason.is_empty(), "理由必须可打印");
        }
    }

    #[test]
    fn keeps_non_user_confirmed_and_global() {
        let entries = vec![
            entry("s1", "尽量用中文回复", MemorySource::UserSaid, "/ws/a", 1),
            entry(
                "g1",
                "尽量用中文回复",
                MemorySource::UserConfirmed,
                GLOBAL_WORKSPACE_ID,
                2,
            ),
        ];
        let plan = plan_profile(&entries, 20);
        assert_eq!(plan.counts(), (0, 2));
    }

    #[test]
    fn limit_keeps_newest_and_explains_the_rest() {
        let entries = vec![
            entry(
                "a",
                "以后都用中文回答我",
                MemorySource::UserConfirmed,
                "/ws",
                10,
            ),
            entry(
                "b",
                "提交信息不要写英文",
                MemorySource::UserConfirmed,
                "/ws",
                30,
            ),
            entry("c", "语气尽量简洁", MemorySource::UserConfirmed, "/ws", 20),
        ];
        let plan = plan_profile(&entries, 2);
        assert_eq!(plan.counts(), (2, 1));
        assert_eq!(plan.promote_ids(), vec!["b".to_string(), "c".to_string()]);
        let dropped = plan
            .items
            .iter()
            .find(|i| i.entry.id == "a")
            .expect("a present");
        assert!(dropped.reason.contains("上限"), "{}", dropped.reason);
    }
}
