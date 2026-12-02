//! Run **Hook 层**：Loop 固定挂点调用插件，不替换内核状态机。
//!
//! 加载：`HookRunner::load_from_plugins()` 扫描 enabled 插件 manifest `contributions.hooks`。

mod bridge;
mod command_hook;
mod guard;
mod runner;
mod workspace_hooks;

pub use bridge::{
    run_lifecycle_hook, run_run_stop_followup, run_subagent_hook, run_tool_hook, HookToolAction,
};

pub use command_hook::CommandHook;
pub use guard::{AllowAllHookGuard, HookGuard, SecurityHookGuard};
pub use runner::HookRunner;
pub use workspace_hooks::runner_for_workspace;

use std::path::Path;
use std::sync::Arc;

use laji_core::{HookEvent, RunHook};
use laji_plugin::{load_registry, parse_manifest_file, plugins_registry_path, HookContribution};
use tracing::warn;

impl HookRunner {
    /// 从 `plugins-registry.json` 加载 enabled 插件的 command hooks。
    pub fn load_from_plugins() -> Self {
        let mut runner = Self::default();
        let registry_path = plugins_registry_path();
        let Ok(reg) = load_registry(&registry_path) else {
            return runner;
        };
        for (id, rec) in &reg.installed {
            if !reg.enabled.get(id).copied().unwrap_or(false) {
                continue;
            }
            let root = Path::new(&rec.path);
            let manifest_path = root.join("laji.plugin.toml");
            let Ok(manifest) = parse_manifest_file(&manifest_path) else {
                continue;
            };
            ingest_manifest_hooks(&mut runner, id, root, &manifest.contributions.hooks);
        }
        runner
    }
}

pub fn ingest_manifest_hooks(
    runner: &mut HookRunner,
    plugin_id: &str,
    plugin_root: &Path,
    hooks: &[HookContribution],
) {
    for h in hooks {
        let Some(event) = HookEvent::parse(&h.event) else {
            warn!(plugin = plugin_id, event = %h.event, "unknown hook event; skipped");
            continue;
        };
        if h.command.trim().is_empty() {
            continue;
        }
        runner.register(Arc::new(CommandHook::new(
            plugin_id,
            vec![event],
            h.command.clone(),
            h.args.clone(),
            plugin_root.to_path_buf(),
            h.timeout_ms,
        )));
    }
}
