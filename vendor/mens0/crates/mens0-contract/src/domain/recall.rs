use serde::{Deserialize, Serialize};

use super::coverage::CoverageRef;
use super::episode::Episode;
use super::semantic::SemanticEntry;

/// 提取线索：user_prompt + 当前活动 coverage（cue-dependent episodic recall）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecallCue {
    pub workspace_id: String,
    pub user_prompt: String,
    pub active_coverage: Vec<CoverageRef>,
}

/// Bounded, workspace-scoped candidate criteria for episode lookup.
#[derive(Debug, Clone, Default)]
pub struct EpisodeSearch {
    pub terms: Vec<String>,
    pub paths: Vec<String>,
    /// UTC creation time of the episode record, as a half-open interval.
    pub recorded_in: Option<(i64, i64)>,
}

/// Recall 计划：双通路输出；**禁止**将 episodes 当 semantic 注入。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecallPlan {
    pub semantic: Vec<SemanticEntry>,
    pub episodes: Vec<Episode>,
    pub skill_hints: Vec<SkillHint>,
}

/// 程序性召回提示：仅 skill_id + 分数，由 Agent 加载 skill。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillHint {
    pub skill_id: String,
    pub score: f32,
    pub last_success_ms: i64,
}
