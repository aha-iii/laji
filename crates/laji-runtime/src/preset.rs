//! Capability preset 解析：CreateRun / 子 agent 共用。

use laji_core::{
    AgentError, AgentResult, ApprovalMode, CapabilitiesSection, ResolvedPreset, SubagentKind,
    SubagentRequest,
};

/// CreateRun 请求的 preset 名 → 已解析快照。
pub fn resolve_for_create(
    caps: &CapabilitiesSection,
    requested: Option<&str>,
) -> AgentResult<Option<ResolvedPreset>> {
    if let Some(name) = requested.filter(|s| !s.trim().is_empty()) {
        return caps
            .resolve(name.trim())
            .ok_or_else(|| AgentError::Other(format!("unknown capability preset {name:?}")))
            .map(Some);
    }
    Ok(caps.resolve_for_run(None))
}

/// 子 agent：显式 preset > explore 默认 `read-only-probe`（若配置存在）。
pub fn resolve_for_subagent(
    caps: &CapabilitiesSection,
    req: &SubagentRequest,
) -> AgentResult<Option<ResolvedPreset>> {
    if let Some(name) = req.preset.as_deref().filter(|s| !s.trim().is_empty()) {
        return caps
            .resolve(name.trim())
            .ok_or_else(|| AgentError::Other(format!("unknown capability preset {name:?}")))
            .map(Some);
    }
    if req.kind == SubagentKind::Explore {
        return Ok(caps.resolve("read-only-probe"));
    }
    Ok(None)
}

/// preset 覆盖审批模式（若 preset 配置了 `approval_mode`）。
pub fn approval_mode_with_preset(
    base: ApprovalMode,
    preset: Option<&ResolvedPreset>,
) -> AgentResult<ApprovalMode> {
    let Some(mode) = preset.and_then(|p| p.approval_mode.as_deref()) else {
        return Ok(base);
    };
    match mode {
        "ask" => Ok(ApprovalMode::Ask),
        "auto" => Ok(ApprovalMode::Auto),
        "read_only" | "readonly" => Ok(ApprovalMode::ReadOnly),
        "plan" => Ok(ApprovalMode::Plan),
        "debug" => Ok(ApprovalMode::Debug),
        other => Err(AgentError::Other(format!(
            "preset approval_mode {other:?} is invalid"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::CapabilityPreset;

    #[test]
    fn explore_falls_back_to_read_only_probe() {
        let caps = CapabilitiesSection {
            presets: vec![CapabilityPreset {
                name: "read-only-probe".into(),
                tools_allow: vec!["builtin:read_*".into()],
                ..Default::default()
            }],
            ..Default::default()
        };
        let p = resolve_for_subagent(
            &caps,
            &SubagentRequest {
                task: "t".into(),
                kind: SubagentKind::Explore,
                max_turns: None,
                preset: None,
            },
        )
        .unwrap();
        assert_eq!(p.as_ref().map(|x| x.name.as_str()), Some("read-only-probe"));
    }
}
