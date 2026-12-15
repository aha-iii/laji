//! 将 [`RecallPlan`] 格式化为 Context L0 段（双通路 + procedural hints）。

use mens0_contract::{Episode, RecallPlan, SemanticEntry};

pub fn format_inject_plan(plan: &RecallPlan, max_chars: usize) -> Option<String> {
    if max_chars == 0 {
        return None;
    }
    let mut parts: Vec<String> = Vec::new();
    if !plan.semantic.is_empty() {
        parts.push(format_semantic_block(&plan.semantic));
    }
    if !plan.episodes.is_empty() {
        parts.push(format_episode_block(&plan.episodes));
    }
    if !plan.skill_hints.is_empty() {
        let lines: Vec<String> = plan
            .skill_hints
            .iter()
            .map(|h| format!("- skill `{}`", h.skill_id))
            .collect();
        parts.push(format!(
            "## Procedural hints (activation history; load skill manifest, not inline body)\n{}",
            lines.join("\n")
        ));
    }
    if parts.is_empty() {
        return None;
    }
    let header = "# mens0 (semantic + episodic + procedural hints)\n\n";
    let full = format!("{header}{}", parts.join("\n\n"));
    // 预算按**字符**而非字节：中文条目按字节切片会切在 UTF-8 中间直接 panic。
    if full.chars().count() <= max_chars {
        return Some(full);
    }
    let marker = "\n… (memory truncated)";
    let marker_chars = marker.chars().count();
    if max_chars <= marker_chars {
        return None;
    }
    let cut = full
        .char_indices()
        .nth(max_chars - marker_chars)
        .map(|(i, _)| i)
        .unwrap_or(full.len());
    Some(format!("{}{}", &full[..cut], marker))
}

fn format_semantic_block(entries: &[SemanticEntry]) -> String {
    let mut lines = vec!["## Semantic (facts)".to_string()];
    for e in entries {
        // 权重不进 prompt：effective_weight 每轮随召回微调，写进文本会让同一条目
        // 每轮都变成新叶块，被下游 append-only 链重复注入。条目 id 的短标签
        // (`m0:` + 8 位 hex) 是下游的条目级去重键：内容更新时按标签原位替换旧版。
        lines.push(format!(
            "- [{}·m0:{}] {}",
            format_source(e.source),
            short_tag(&e.id),
            e.content
        ));
    }
    lines.join("\n")
}

fn short_tag(id: &str) -> String {
    id.chars().take(8).collect()
}

fn format_episode_block(episodes: &[Episode]) -> String {
    let mut lines = vec!["## Episodic (past tasks; verify paths)".to_string()];
    for e in episodes {
        let tag = short_tag(&e.id);
        lines.push(format!("### m0:{} {}", tag, e.title));
        if !e.outcome_excerpt.is_empty() {
            lines.push(format!("- outcome: m0:{} {}", tag, e.outcome_excerpt));
        }
        if !e.files_changed.is_empty() {
            lines.push(format!(
                "- files: m0:{} {}",
                tag,
                e.files_changed.join(", ")
            ));
        }
    }
    lines.join("\n")
}

fn format_source(s: mens0_contract::MemorySource) -> &'static str {
    use mens0_contract::MemorySource;
    match s {
        MemorySource::UserConfirmed => "verified",
        MemorySource::SessionDigest => "digest",
        MemorySource::Reconsolidation => "recon",
        _ => "tentative",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mens0_contract::{Episode, RecallPlan, SemanticEntry};

    fn entry(id: &str, content: &str, weight: f32) -> SemanticEntry {
        SemanticEntry {
            id: id.into(),
            workspace_id: "ws".into(),
            content: content.into(),
            source: mens0_contract::MemorySource::Inferred,
            confidence: 0.5,
            base_weight: weight,
            effective_weight: weight,
            recall_count: 0,
            provenance: Default::default(),
            last_recalled_ms: 0,
            created_at_ms: 0,
            supersedes: None,
            revoked: false,
        }
    }

    #[test]
    fn entries_carry_stable_tags_and_ignore_weight() {
        let e = entry("a1b2c3d4-1111-2222-3333-444455556666", "fact", 1.0);
        let plan1 = RecallPlan {
            semantic: vec![e.clone()],
            episodes: vec![],
            skill_hints: vec![],
        };
        let mut e2 = e.clone();
        e2.effective_weight = 9.7;
        let plan2 = RecallPlan {
            semantic: vec![e2],
            episodes: vec![],
            skill_hints: vec![],
        };
        let text1 = format_inject_plan(&plan1, 10_000).unwrap();
        let text2 = format_inject_plan(&plan2, 10_000).unwrap();
        assert_eq!(text1, text2, "权重微调不得改变条目文本（append-only 链的 seen 去重依赖它）");
        assert!(text1.contains("- [tentative·m0:a1b2c3d4] fact"), "标签取 id 前 8 位 hex: {text1}");
    }

    #[test]
    fn episodes_tag_title_and_outcome_lines() {
        let ep = Episode {
            id: "deadbeef-1111".into(),
            workspace_id: "ws".into(),
            session_root_run_id: "r".into(),
            title: "task".into(),
            narrative: String::new(),
            coverage: vec![],
            files_changed: vec!["a.rs".into()],
            outcome_excerpt: "ok".into(),
            created_at_ms: 0,
            revoked: false,
        };
        let plan = RecallPlan {
            semantic: vec![],
            episodes: vec![ep],
            skill_hints: vec![],
        };
        let text = format_inject_plan(&plan, 10_000).unwrap();
        assert!(text.contains("### m0:deadbeef task"), "标题行带标签: {text}");
        assert!(text.contains("- outcome: m0:deadbeef ok"));
        assert!(text.contains("- files: m0:deadbeef a.rs"));
    }
}
