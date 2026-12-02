//! 意图路由 Port：插件 / 扩展 registry 可替换默认 [`laji_intent::DefaultIntentRouter`]。
//!
//! v1：runtime 使用内置 [`laji_intent::DefaultIntentRouter`]；extensions 注册自定义实现时为 P2 接线点。

use crate::domain::intent::{IntentRouteDecision, IntentRouteInput};

/// 将用户 prompt + refine 结果映射为有效工具面决策。
pub trait IntentRouterPort: Send + Sync {
    fn route(&self, input: &IntentRouteInput<'_>) -> IntentRouteDecision;
}
