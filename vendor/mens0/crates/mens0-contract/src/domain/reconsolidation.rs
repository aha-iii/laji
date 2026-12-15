use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReconsolidationOpKind {
    Strengthen,
    MergeToSemantic,
    ProposeSupersede,
}

/// 再巩固只允许 schema 化 op；禁止自由文本直接覆盖 semantic。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReconsolidationOp {
    pub kind: ReconsolidationOpKind,
    pub target_entry_id: Option<String>,
    pub new_content: Option<String>,
    pub delta_confidence: f32,
}
