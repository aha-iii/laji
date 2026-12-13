//! 重读本地 `config.toml` 并热更新 ModelRouter 与 MCP 槽位（`ReloadLocalConfig` RPC）。

use laji_core::load_config_file;
use laji_mcp::{McpHub, McpSyncReport};
use laji_protocol::v1::ReloadLocalConfigResponse;
use laji_security::protection::ProtectionRegistry;
use tonic::Status;
use tracing::{info, warn};

use crate::boot::{build_governance, build_security_engine};
use crate::state::DaemonState;
use crate::sync_plan_fetch;
use std::sync::Arc;

pub async fn reload_local_config(
    state: &Arc<DaemonState>,
    mcp: &Arc<McpHub>,
) -> Result<ReloadLocalConfigResponse, Status> {
    let config = load_config_file().map_err(|e| Status::invalid_argument(e.to_string()))?;
    config
        .model
        .validate()
        .map_err(|e| Status::invalid_argument(e.to_string()))?;
    let (mcp_servers, mcp_invalid) = config.mcp.partition_valid();
    for (name, err) in &mcp_invalid {
        warn!(server = %name, error = %err, "mcp server config invalid; skipped");
    }

    {
        let mut base = state.local_model_base.write().await;
        *base = config.model.clone();
    }

    // `[permissions]` + `[security]`：重建治理链与安全引擎并换芯，
    // 让联网开关、受保护路径、供应链门控即改即生效。
    // mode 语法先于换芯校验（mode 的运行期消费方在 boot 期已固化，这里保持同样的严格度）。
    config
        .permissions
        .approval_mode()
        .map_err(|e| Status::invalid_argument(format!("[permissions]: {}", e)))?;
    // 受保护路径表随配置重建（用户追加的 extra 会变）；账本从 state 复用，保住 Run 级计数。
    let protection = Arc::new(ProtectionRegistry::for_host(
        laji_core::data_dir(),
        &config.security.protected.extra,
    ));
    let next_engine = Arc::new(
        build_security_engine(
            &config,
            &protection,
            &state.security_ledger,
            state.audit.as_ref(),
        )
        .map_err(|e| Status::invalid_argument(format!("[security]: {}", e)))?,
    );
    state.security.swap(next_engine.clone());
    // `[runtime]`：审批超时、并发上限与各阶段预算热替换 —— 已在跑的 Run 用自己那份快照，
    // 下一次建 Run 生效（设置页改完不必重启 daemon）。
    state.executor.set_runtime(config.runtime.clone());
    // `[hints]`：行为提示档位（todo 等）同路热替换。裁决在下次建 Run 时重算，
    // 已在跑的 Run 沿用它自己那份——所以改档位不必重启 daemon，也不会让半途的任务
    // 中途长出/丢掉清单提示。
    state.executor.set_hints(config.hints.clone());
    let next_governance = build_governance(&config, next_engine)
        .map_err(|e| Status::invalid_argument(format!("[security]/[permissions]: {}", e)))?
        // 复用同一个标志：换芯不该把用户刚点开的「临时放开」关掉。
        .with_relax(state.security_relax.flag());
    state.executor.governance.swap(Arc::new(next_governance));
    // 工作区级收紧以全局 `[security]` 为基线，所以全局改完必须把工厂一起重建；
    // 否则带 `.laji/config.toml` 的 Run 会继续叠在旧基线上。
    *state
        .executor
        .workspace_governance
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) =
        Some(crate::boot::workspace_governance_factory(
            &config,
            &state.security_ledger,
            state.audit.as_ref(),
            state.security_relax.flag(),
        ));

    let profiles_before = state.executor.router.read().await.list_profiles().len();
    let merged = sync_plan_fetch::merged_model_section(&config.model).await;
    let next_router = sync_plan_fetch::build_router(&merged).map_err(|e| Status::internal(e))?;
    {
        let mut guard = state.executor.router.write().await;
        *guard = next_router;
    }
    let profiles_after = state.executor.router.read().await.list_profiles().len();
    let model_profiles_updated = u32::from(profiles_before != profiles_after);

    let report = mcp.sync_from_config(&mcp_servers).await;
    sync_tool_registry(state, mcp, &report)
        .await
        .map_err(|e| Status::internal(e))?;

    info!(
        model_profiles_updated,
        mcp_added = report.added.len(),
        mcp_removed = report.removed.len(),
        mcp_reloaded = report.reloaded.len(),
        "local config hot-reloaded"
    );

    Ok(ReloadLocalConfigResponse {
        model_profiles_updated,
        mcp_added: report.added,
        mcp_removed: report.removed,
        mcp_reloaded: report.reloaded,
        error: String::new(),
    })
}

async fn sync_tool_registry(
    state: &DaemonState,
    mcp: &Arc<McpHub>,
    report: &McpSyncReport,
) -> Result<(), String> {
    for name in &report.removed {
        let prefix = McpHub::namespace(name);
        state
            .executor
            .tools
            .replace_namespace(&prefix, vec![])
            .map_err(|e| e.to_string())?;
    }
    for name in report.added.iter().chain(&report.reloaded) {
        let prefix = McpHub::namespace(name);
        let tools = mcp.tools_for(name).await;
        state
            .executor
            .tools
            .replace_namespace(&prefix, tools)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
