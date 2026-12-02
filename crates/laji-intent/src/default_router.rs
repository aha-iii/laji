//! 内置意图路由器：规则 + LLM merge（见 [`crate::router::route_intent`]）。

use laji_core::domain::intent::IntentRouteDecision;
use laji_core::ports::intent_router::IntentRouterPort;

use laji_core::IntentRouteInput;

use crate::router::route_intent;

/// 内置路由器：规则 + LLM merge（见 [`route_intent`]）。
#[derive(Debug, Default, Clone, Copy)]
pub struct DefaultIntentRouter;

impl IntentRouterPort for DefaultIntentRouter {
    fn route(&self, input: &IntentRouteInput<'_>) -> IntentRouteDecision {
        route_intent(input)
    }
}
