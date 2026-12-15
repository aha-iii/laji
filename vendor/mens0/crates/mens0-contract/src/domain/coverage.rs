use serde::{Deserialize, Serialize};

/// Evidence 绑定：情景记忆编码情境（与 Laji Coverage 对齐，JSON 存 episodes 表）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoverageRef {
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
}
