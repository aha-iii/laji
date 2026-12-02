//! 专家能力包接入：主 Run 与子 agent 共用。

use laji_context::experts::{require_expert_manifest, ExpertManifest};
use laji_core::{AgentError, AgentResult, ExpertSelection, ModelConfig};
use laji_expert::{
    resolve_expert_capabilities, validate_resolved_mcp, ParentExpertContext,
    ResolvedExpertCapabilities,
};
use tracing::warn;

/// 加载并合成专家能力；`Registry` / `Disabled` 返回 `Ok(None)`。
pub fn load_expert_capabilities(
    selection: &ExpertSelection,
    parent_mcp_servers: &[String],
) -> AgentResult<Option<ResolvedExpertCapabilities>> {
    match selection {
        ExpertSelection::Disabled | ExpertSelection::Registry | ExpertSelection::Ids(_) => Ok(None),
        ExpertSelection::Id(_) => {
            let manifest = require_expert_manifest(selection)?;
            Ok(Some(apply_manifest(&manifest, parent_mcp_servers)))
        }
    }
}

/// 已知 manifest 时合成（测试 / 插件安装预览）。
pub fn apply_manifest(
    manifest: &ExpertManifest,
    parent_mcp_servers: &[String],
) -> ResolvedExpertCapabilities {
    let caps = resolve_expert_capabilities(
        &manifest.snapshot(),
        &ParentExpertContext {
            mcp_servers: parent_mcp_servers.to_vec(),
        },
    );
    if let Some(msg) = validate_resolved_mcp(&manifest.snapshot(), &caps) {
        warn!(expert = %manifest.id, "{msg}");
    }
    caps
}

/// 将专家默认 model/preset 合并进 Run 启动参数（spawn 显式值优先）。
pub fn merge_expert_model_preset(
    caps: &ResolvedExpertCapabilities,
    model: &mut ModelConfig,
    preset_name: &mut Option<String>,
) {
    if preset_name.is_none() {
        if let Some(ref p) = caps.preset_name {
            if !p.trim().is_empty() {
                *preset_name = Some(p.trim().to_string());
            }
        }
    }
    if model.profile.trim().is_empty() {
        if let Some(ref p) = caps.model_profile {
            if !p.trim().is_empty() {
                model.profile = p.trim().to_string();
            }
        }
    }
}

/// 供 [`resolve_run_tools`] 的专家 overlay 字段。
pub fn expert_run_tools_fields(
    caps: &Option<ResolvedExpertCapabilities>,
) -> (Option<Vec<String>>, bool) {
    match caps {
        Some(c) => (c.tool_allowlist.clone(), c.mcp_disabled),
        None => (None, false),
    }
}

/// 专家 tools 与当前 registry 求交后为空则 fail-closed（避免无工具空跑）。
pub fn ensure_expert_tools_non_empty(
    expert_id: &str,
    caps: &ResolvedExpertCapabilities,
    tool_count: usize,
) -> AgentResult<()> {
    if caps.tool_allowlist.is_some() && tool_count == 0 {
        return Err(AgentError::Other(format!(
            "expert `{expert_id}` tool allowlist intersects to zero tools for this run mode"
        )));
    }
    Ok(())
}
