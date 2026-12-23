//! A stalled session can spend one existing round on a different strategy.
//! No extra writer, background calls, or additional action/timeout budget.
use super::*;

pub(super) fn profile(planner: &ModelConfig, primary: &ModelConfig) -> Option<ModelConfig> {
    // Only undo an automatic fast substitution on the same endpoint and account.
    // A pinned planner can only use its own original reasoning settings.
    let original = if dispatch::sibling(planner, primary) {
        primary
    } else {
        planner
    };
    if !original.supports_vision
        || (!original.supports_reasoning && original.model_id == planner.model_id)
    {
        return None;
    }
    let mut cfg = original.clone();
    cfg.require_tool_call = false;
    cfg.supports_tools = false;
    cfg.adapter.disable_thinking = false;
    Some(cfg)
}

#[derive(Default)]
pub(super) struct RecoveryController {
    searched_tabs: bool,
    pub last_failure: Option<(StreamAction, u32, String)>,
    used: u8,
    pending: Option<&'static str>,
    driver_errors: u8,
    last: Option<u32>,
}

impl RecoveryController {
    pub fn rejected(&mut self, other: &StreamAction, e: &str) -> u32 {
        self.failed();
        let count = match &self.last_failure {
            Some((prev, n, _)) if prev.same_or_near(other) => n + 1,
            _ => 1,
        };
        let cause = e
            .split_whitespace()
            .find(|s| {
                s.starts_with("E_")
                    && s.len() <= 48
                    && s.bytes().all(|b| b.is_ascii_uppercase() || b == b'_')
            })
            .map(str::to_owned)
            .unwrap_or_else(|| {
                let first = e.lines().next().unwrap_or("").trim();
                let clipped: String = first.chars().take(72).collect();
                if clipped.is_empty() {
                    "驱动拒绝操作".into()
                } else {
                    clipped
                }
            });
        self.last_failure = Some((other.clone(), count, cause));

        count
    }

    // Re-enter observation only if a read-only search provides new evidence.
    pub async fn recover_target(
        &mut self,
        goal: &str,
        geom: &FrameGeometry,
        sink: &evidence::MeasuredSink<'_>,
        round: u32,
        max_rounds: u32,
        remaining: Duration,
    ) -> Result<Option<String>, String> {
        if self.searched_tabs
            || !cfg!(windows)
            || !geom.frontmost
            || !matches!(geom.app.as_str(), "chrome" | "msedge")
            || round >= max_rounds
            || remaining <= Duration::from_secs(3)
        {
            return Ok(None);
        }
        self.searched_tabs = true;
        sink.progress("检查其他窗口中的已有标签页".into(), round, max_rounds);
        resolver::TargetResolver::discover(goal, geom, sink).await
    }

    pub(super) fn failed(&mut self) {
        self.driver_errors = self.driver_errors.saturating_add(1);
        if self.driver_errors == 2 {
            self.request("The driver rejected consecutive actions.");
        }
    }

    pub(super) fn acknowledged(&mut self) {
        self.last_failure = None;
        self.driver_errors = 0;
    }

    pub(super) fn request(&mut self, reason: &'static str) {
        self.pending = Some(reason);
    }

    pub(super) fn take(
        &mut self,
        round: u32,
        remaining: Duration,
        timeout: Duration,
    ) -> Option<&'static str> {
        let reason = self.pending.take()?;
        if self.used >= 2 || self.last.is_some_and(|r| round <= r + 1) || remaining <= timeout {
            return None;
        }
        self.last = Some(round);
        self.used += 1;
        Some(reason)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_respects_pins_credentials_and_configured_budget() {
        let mut main = ModelConfig::direct("test", "large", "https://same.invalid");
        main.profile = "auto-main".into();
        main.supports_vision = true;
        main.supports_reasoning = true;
        main.reasoning_budget_tokens = 1536;
        let mut fast = main.clone();
        fast.profile = "auto-quick".into();
        fast.model_id = "small".into();
        fast.supports_reasoning = false;
        let cfg = profile(&fast, &main).unwrap();
        assert_eq!(cfg.model_id, "large");
        assert_eq!(cfg.reasoning_budget_tokens, 1536);
        assert!(!cfg.supports_tools && !cfg.require_tool_call && !cfg.adapter.disable_thinking);
        fast.api_key_env = "another".into();
        assert!(profile(&fast, &main).is_none());
        fast.api_key_env = main.api_key_env.clone();
        fast.profile = "desktop-fast".into();
        assert!(profile(&fast, &main).is_none());
        fast.supports_reasoning = true;
        assert_eq!(profile(&fast, &main).unwrap().model_id, "small");
    }

    #[test]
    fn bounded_recovery_never_runs_back_to_back_or_near_deadline() {
        let mut state = RecoveryController::default();
        let reserve = Duration::from_secs(8);
        state.failed();
        state.acknowledged();
        state.failed();
        assert_eq!(state.take(2, reserve*2, reserve), None);
        state.failed();
        assert!(state.take(3, reserve*2, reserve).is_some());
        for (round, remaining, ok) in [(4, reserve*2, false), (5, reserve, false),
                                       (6, reserve*2, true), (8, reserve*2, false)] {
            state.request("test");
            assert_eq!(state.take(round, remaining, reserve).is_some(), ok);
        }
    }
}
