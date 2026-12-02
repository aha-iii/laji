//! 可插拔 Plan 后端：本地（Loop + `ModelClient`）与 Cursor Cloud Agents API。

mod context;
mod cursor;
mod local;

use std::sync::Arc;

use laji_core::{
    config::{PlannerBackendKind, PlannerSection},
    PlannerClient,
};

pub use context::format_planning_context;
pub use cursor::CursorCloudPlanner;
pub use local::LocalPlanner;

/// 按 `[planner]` 配置构造规划后端；daemon 启动时调用一次。
pub fn build_planner(section: &PlannerSection) -> Arc<dyn PlannerClient> {
    match section.backend {
        PlannerBackendKind::Local => Arc::new(LocalPlanner),
        PlannerBackendKind::Cursor => Arc::new(CursorCloudPlanner::new(section.cursor.clone())),
    }
}
