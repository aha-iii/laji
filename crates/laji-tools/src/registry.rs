use std::path::Path;
use std::sync::{Arc, RwLock};

use laji_core::{
    AgentError, AgentResult, Tool, ToolDefinition, ToolInvocationResult, ToolKind, ToolPattern,
};

/// 通用 `intent` 参数：模型给这次调用写一句动作短语，UI 拿它当时间线步骤行的标题。
///
/// 叫 `intent` 而不是 `title`：`title` 是 JSON Schema 自带的元信息关键字，slim 模式会把
/// schema 里的 `title` 当描述性关键字剔掉（`laji_context::slim_tools`），参数会随之消失。
///
/// 只注入 `builtin:` 工具：MCP server 会严格校验入参，多带一个字段会被判非法。
const INTENT_PARAM_DESCRIPTION: &str = "Required. One line (<= 20 chars, no trailing punctuation) \
     saying what this step is doing, in the user's typing language — 'Locate the render loop' / \
     '定位渲染循环'. The run timeline shows it as the title of the fold row that hides this \
     call, so describe the work, not the call: '补 3 条测试', not 'apply_patch'.";

fn with_intent_parameter(mut definition: ToolDefinition) -> ToolDefinition {
    if !definition.name.starts_with("builtin:") {
        return definition;
    }
    let Some(root) = definition.parameters_schema.as_object_mut() else {
        return definition;
    };
    {
        let props = root
            .entry("properties")
            .or_insert_with(|| serde_json::Value::Object(Default::default()));
        let Some(props) = props.as_object_mut() else {
            return definition;
        };
        props.entry("intent").or_insert_with(|| {
            serde_json::json!({
                "type": "string",
                "description": INTENT_PARAM_DESCRIPTION,
            })
        });
    }
    // 可选时模型会整段漏填（`run_terminal` 实测 12 次全漏），那一批就没有折叠条、工具行裸着。
    // 进 required 才算给了模型一个非填不可的口子。
    let required = root
        .entry("required")
        .or_insert_with(|| serde_json::Value::Array(Vec::new()));
    if let Some(required) = required.as_array_mut() {
        if !required.iter().any(|v| v == "intent") {
            required.push(serde_json::Value::String("intent".into()));
        }
    }
    definition
}

/// 非 Side 工具进 LLM 的默认上限（字节）；Side 由 runtime spill + [`SideSpillLimits`] 处理。
pub const MAX_TOOL_OUTPUT: usize = 32 * 1024;

/// Loop 按名识别的 builtin 工具：subagent 族需要注入 `SubagentService`；`update_todos` 走旁路事件。
pub const SUBAGENT_TOOL: &str = "builtin:subagent";
pub const ASYNC_SUBAGENT_TOOL: &str = "builtin:async_subagent";
pub const WAIT_SUBAGENT_TOOL: &str = "builtin:wait_subagent";
pub const LIST_SUBAGENTS_TOOL: &str = "builtin:list_subagents";
pub const CANCEL_SUBAGENT_TOOL: &str = "builtin:cancel_subagent";
pub const SUSPEND_SUBAGENT_TOOL: &str = "builtin:suspend_subagent";
pub const RESUME_SUBAGENT_TOOL: &str = "builtin:resume_subagent";
pub const SEND_SUBAGENT_TOOL: &str = "builtin:send_subagent";
/// Deprecated alias for [`SUBAGENT_TOOL`].
pub const SPAWN_SUBAGENT_TOOL: &str = "builtin:spawn_subagent";

const SUBAGENT_TOOL_NAMES: &[&str] = &[
    SUBAGENT_TOOL,
    ASYNC_SUBAGENT_TOOL,
    WAIT_SUBAGENT_TOOL,
    LIST_SUBAGENTS_TOOL,
    CANCEL_SUBAGENT_TOOL,
    SUSPEND_SUBAGENT_TOOL,
    RESUME_SUBAGENT_TOOL,
    SEND_SUBAGENT_TOOL,
    SPAWN_SUBAGENT_TOOL,
];
pub const UPDATE_TODOS_TOOL: &str = "builtin:update_todos";
pub const REMEMBER_TOOL: &str = "builtin:remember";
pub const FORGET_MEMORY_TOOL: &str = "builtin:forget_memory";
pub const CORRECT_MEMORY_TOOL: &str = "builtin:correct_memory";
pub const ASK_QUESTIONS_TOOL: &str = "builtin:ask_questions";
pub const WEB_SEARCH_TOOL: &str = "builtin:web_search";
pub const WEB_FETCH_TOOL: &str = "builtin:web_fetch";
pub const READ_LINTS_TOOL: &str = "builtin:read_lints";
pub const FIX_LINTS_TOOL: &str = "builtin:fix_lints";
pub const BROWSER_NAVIGATE_TOOL: &str = "builtin:browser_navigate";
pub const BROWSER_SNAPSHOT_TOOL: &str = "builtin:browser_snapshot";
pub const BROWSER_CLICK_TOOL: &str = "builtin:browser_click";
pub const BROWSER_TYPE_TOOL: &str = "builtin:browser_type";
pub const GENERATE_IMAGE_TOOL: &str = "builtin:generate_image";
pub const GENERATE_VIDEO_TOOL: &str = "builtin:generate_video";
pub const EDIT_NOTEBOOK_TOOL: &str = "builtin:edit_notebook";
pub const APP_PROBE_TOOL: &str = "builtin:app_probe";
pub const APP_EVAL_TOOL: &str = "builtin:app_eval";
pub const APP_INPUT_TOOL: &str = "builtin:app_input";
/// 操作「别的应用」的桌面手（macOS AX / Windows UI Automation）。
pub const COMPUTER_USE_TOOL: &str = "builtin:computer_use";

/// 桌面运行时自省工具组。
///
/// 属于 **Repo tier**，但只应在 **Debug 模式**（`ApprovalMode::Debug`）组装，
/// 或由显式 `tool_allowlist`（如 `verifier` 专家）点名。
/// 门控在 `laji_runtime::run_capabilities::resolve_run_tools`（合并后再收窄）。
pub const APP_RUNTIME_TOOLS: &[&str] = &[APP_PROBE_TOOL, APP_EVAL_TOOL, APP_INPUT_TOOL];

/// Chat / Code 面均注入的通用 builtin（与 Repo tier 正交）。
pub const UNIVERSAL_BUILTIN_TOOLS: &[&str] = &[
    WEB_SEARCH_TOOL,
    WEB_FETCH_TOOL,
    READ_LINTS_TOOL,
    FIX_LINTS_TOOL,
    BROWSER_NAVIGATE_TOOL,
    BROWSER_SNAPSHOT_TOOL,
    BROWSER_CLICK_TOOL,
    BROWSER_TYPE_TOOL,
    GENERATE_IMAGE_TOOL,
    GENERATE_VIDEO_TOOL,
];

/// 内置 + MCP 工具的注册表；Loop 仅通过 `invoke` 调用。
///
/// 内部以 `Arc<RwLock<_>>` 共享：`clone()` 得到的是同一张表的句柄，daemon 在 MCP server
/// 热重载时调用 [`ToolRegistry::replace_namespace`]，所有持有句柄的地方立即看到新工具集。
/// Run 开始时用 [`ToolRegistry::snapshot`]（以及 `read_only()` / `without_subagents()`，
/// 它们都返回独立副本）固定本 Run 的工具列表：正在执行的 Run 不受重载影响，新 Run 才看到变化。
///
/// 锁只在同步的查表操作内持有，`invoke` 在拿到 `Arc<dyn Tool>` 后释放锁再 await。
#[derive(Clone)]
pub struct ToolRegistry {
    tools: Arc<RwLock<Vec<Arc<dyn Tool>>>>,
}

impl ToolRegistry {
    fn from_vec(tools: Vec<Arc<dyn Tool>>) -> Self {
        Self {
            tools: Arc::new(RwLock::new(tools)),
        }
    }

    /// 读锁；锁中毒只可能来自持锁期间 panic（本类型内没有会 panic 的持锁路径），按空表处理并记录。
    fn read(&self) -> Vec<Arc<dyn Tool>> {
        match self.tools.read() {
            Ok(g) => g.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }

    /// 空注册表；由 Harness `assemble_tool_registry` 填充。
    pub fn empty() -> Self {
        Self::from_vec(Vec::new())
    }

    /// 全部 builtin（`run_terminal` 在 Windows 用默认 PowerShell）；扩展 MCP 时用 `register` 追加。
    pub fn builtin() -> Self {
        Self::builtin_with_shell(laji_core::WindowsShell::default())
    }

    /// 全部 builtin，`run_terminal` 的 Windows shell 来自 `config.toml [tools.shell].windows`。
    pub fn builtin_with_shell(windows_shell: laji_core::WindowsShell) -> Self {
        Self::builtin_with_config(windows_shell, &laji_core::ToolsSection::default())
    }

    /// 全部 builtin（含 `[tools.web]` / `[tools.lints]` 控制的通用工具）。
    pub fn builtin_with_config(
        windows_shell: laji_core::WindowsShell,
        tools_cfg: &laji_core::ToolsSection,
    ) -> Self {
        Self::from_vec(builtin_tool_arcs(
            windows_shell,
            &tools_cfg.shell_guard,
            tools_cfg,
            laji_core::ReadPageLimits::default(),
        ))
    }

    /// Universal tier：联网与 lint；由 `[tools.web]` / `[tools.lints]` 开关控制。
    pub fn universal_tools_from(&self, enabled: &[&str]) -> Self {
        let allow: std::collections::HashSet<&str> = enabled.iter().copied().collect();
        Self::from_vec(
            self.read()
                .into_iter()
                .filter(|t| allow.contains(t.name()))
                .collect(),
        )
    }

    /// 当前工具集的独立副本：之后对原表的 `register` / `replace_namespace` 不影响它。
    pub fn snapshot(&self) -> Self {
        Self::from_vec(self.read())
    }

    /// 按 Harness tool provider 白名单过滤；空列表 = 不过滤。
    pub fn filter_by_providers(&self, providers: &[String]) -> Self {
        if providers.is_empty() {
            return self.snapshot();
        }
        Self::from_vec(
            self.read()
                .into_iter()
                .filter(|t| laji_core::tool_matches_any_provider(t.name(), providers))
                .collect(),
        )
    }

    /// 按 preset 过滤工具：先应用 `tools_allow`/`tools_deny`，返回独立副本。
    pub fn filter_by_preset(&self, preset: &laji_core::ResolvedPreset) -> Self {
        Self::from_vec(
            self.read()
                .into_iter()
                .filter(|t| preset.tool_allowed(t.name()).is_none())
                .collect(),
        )
    }

    /// 去掉 subagent 工具族：达到 `[runtime].max_subagent_depth` 的 Run 不该再看到它们。
    /// 返回独立副本。
    pub fn without_subagents(&self) -> Self {
        Self::from_vec(
            self.read()
                .into_iter()
                .filter(|t| !SUBAGENT_TOOL_NAMES.contains(&t.name()))
                .collect(),
        )
    }

    /// 限定 MCP 命名空间：保留全部 builtin，仅保留 `mcp:<server>:*` 且 server 在 `servers` 内的工具。
    /// `servers` 为空时不做过滤（Agent 从完整 MCP 目录按需选用）。
    pub fn filter_by_mcp_servers(&self, servers: &[String]) -> Self {
        if servers.is_empty() {
            return Self::from_vec(self.read());
        }
        let allowed: std::collections::HashSet<&str> = servers.iter().map(|s| s.as_str()).collect();
        Self::from_vec(
            self.read()
                .into_iter()
                .filter(|t| {
                    let name = t.name();
                    if !name.starts_with("mcp:") {
                        return true;
                    }
                    let rest = name.strip_prefix("mcp:").unwrap_or("");
                    let server = rest.split(':').next().unwrap_or("");
                    allowed.contains(server)
                })
                .collect(),
        )
    }

    /// 与 allowlist 求交：仅保留 `names` 中命中的工具（基于当前 registry 副本）。
    ///
    /// 条目走 [`ToolPattern`]，与 `[[capabilities.presets]]` 的 `tools_allow` 同一套语法：
    /// `builtin:read_*`、`mcp:*`、`mcp:github:*` 都能命中。专家清单里的短名
    /// （`read_file`）已由 `laji_expert` 归一化成 `builtin:read_file`。
    pub fn intersect_tool_names(&self, names: &[String]) -> Self {
        if names.is_empty() {
            return ToolRegistry::empty();
        }
        let allowed: Vec<ToolPattern> = names.iter().map(|s| ToolPattern::new(s)).collect();
        Self::from_vec(
            self.read()
                .into_iter()
                .filter(|t| allowed.iter().any(|p| p.matches(t.name())))
                .collect(),
        )
    }

    /// 去掉全部 `mcp:*` 工具；builtin / 插件非 MCP 保留。
    pub fn without_mcp_tools(&self) -> Self {
        Self::from_vec(
            self.read()
                .into_iter()
                .filter(|t| !t.name().starts_with("mcp:"))
                .collect(),
        )
    }

    /// 去掉指定内部工具名；其它工具保留。
    pub fn without_tool_names(&self, names: &[String]) -> Self {
        if names.is_empty() {
            return self.snapshot();
        }
        let blocked: std::collections::HashSet<&str> = names.iter().map(|s| s.as_str()).collect();
        Self::from_vec(
            self.read()
                .into_iter()
                .filter(|t| !blocked.contains(t.name()))
                .collect(),
        )
    }

    /// 去掉桌面运行时自省工具（[`APP_RUNTIME_TOOLS`]：`app_probe` / `app_eval` / `app_input`）。
    ///
    /// 这些工具只在 Debug 模式组装，或由显式 `tool_allowlist` 点名（如 `verifier` 专家）；
    /// 普通 Ask / Auto / ReadOnly / Plan Run 拿到的 `base` 或 `read_only()` 会带上它们，
    /// 因此由 `laji_runtime::run_capabilities::resolve_run_tools` 在合并后统一摘除。
    pub fn without_app_runtime_tools(&self) -> Self {
        Self::from_vec(
            self.read()
                .into_iter()
                .filter(|t| !APP_RUNTIME_TOOLS.contains(&t.name()))
                .collect(),
        )
    }

    /// 去掉指定 MCP server 的全部工具（`mcp:<server>:*`）；builtin 与其它 server 保留。
    pub fn without_mcp_servers(&self, servers: &[String]) -> Self {
        if servers.is_empty() {
            return self.snapshot();
        }
        let blocked: std::collections::HashSet<&str> = servers.iter().map(|s| s.as_str()).collect();
        Self::from_vec(
            self.read()
                .into_iter()
                .filter(|t| {
                    let name = t.name();
                    if !name.starts_with("mcp:") {
                        return true;
                    }
                    let rest = name.strip_prefix("mcp:").unwrap_or("");
                    let server = rest.split(':').next().unwrap_or("");
                    !blocked.contains(server)
                })
                .collect(),
        )
    }

    /// lazy + Ask：去掉低频 memory 与重复写 builtin；Session 工具由 [`Self::session_tools_from`] 单独合并。
    pub fn lazy_ask_surface(&self) -> Self {
        const EXCLUDE_BUILTIN: &[&str] = &[
            REMEMBER_TOOL,
            FORGET_MEMORY_TOOL,
            CORRECT_MEMORY_TOOL,
            ASK_QUESTIONS_TOOL,
            "builtin:edit_files",
            "builtin:delete_file",
            "builtin:rename_file",
            EDIT_NOTEBOOK_TOOL,
            SPAWN_SUBAGENT_TOOL,
            ASYNC_SUBAGENT_TOOL,
            // Debug-only introspection: never advertise it on the sparse Ask surface.
            APP_PROBE_TOOL,
            APP_EVAL_TOOL,
            APP_INPUT_TOOL,
        ];
        Self::from_vec(
            self.read()
                .into_iter()
                .filter(|t| {
                    let name = t.name();
                    if UNIVERSAL_BUILTIN_TOOLS.contains(&name) {
                        return false;
                    }
                    !name.starts_with("builtin:") || !EXCLUDE_BUILTIN.contains(&name)
                })
                .collect(),
        )
    }

    /// Tier-0 Session 工具（与 ToolSurface 正交）：澄清与 Plan/Auto 下的 todos。
    pub fn session_tools_from(&self, include_update_todos: bool) -> Self {
        let mut allow: Vec<&str> = vec![ASK_QUESTIONS_TOOL];
        if include_update_todos {
            allow.push(UPDATE_TODOS_TOOL);
        }
        Self::from_vec(
            self.read()
                .into_iter()
                .filter(|t| allow.contains(&t.name()))
                .collect(),
        )
    }

    /// 无人值守定时任务：仅保留可选 `update_todos`，不含澄清/Plan 切换工具。
    pub fn session_tools_unattended(&self, include_update_todos: bool) -> Self {
        let allow: Vec<&str> = if include_update_todos {
            vec![UPDATE_TODOS_TOOL]
        } else {
            Vec::new()
        };
        if allow.is_empty() {
            return Self::empty();
        }
        Self::from_vec(
            self.read()
                .into_iter()
                .filter(|t| allow.contains(&t.name()))
                .collect(),
        )
    }

    /// Sub-agent 工具族（与 ToolSurface 正交）；`can_spawn=false` 时由 [`Self::without_subagents`] 去掉。
    pub fn subagent_tools_from(&self) -> Self {
        Self::from_vec(
            self.read()
                .into_iter()
                .filter(|t| SUBAGENT_TOOL_NAMES.contains(&t.name()))
                .collect(),
        )
    }

    /// 去掉全部 builtin，仅保留 MCP（再按 server 白名单过滤）。
    pub fn mcp_only(&self, servers: &[String]) -> Self {
        if servers.is_empty() {
            return Self::empty();
        }
        let allowed: std::collections::HashSet<&str> = servers.iter().map(|s| s.as_str()).collect();
        Self::from_vec(
            self.read()
                .into_iter()
                .filter(|t| {
                    let name = t.name();
                    if !name.starts_with("mcp:") {
                        return false;
                    }
                    let rest = name.strip_prefix("mcp:").unwrap_or("");
                    let server = rest.split(':').next().unwrap_or("");
                    allowed.contains(server)
                })
                .collect(),
        )
    }

    /// 去掉全部 builtin，保留所有 MCP（不按 server 过滤）。
    pub fn strip_repo_builtins(&self) -> Self {
        Self::from_vec(
            self.read()
                .into_iter()
                .filter(|t| t.name().starts_with("mcp:"))
                .collect(),
        )
    }

    /// 按工具名并集合并；`self` 优先保留同名工具。
    pub fn union(&self, other: &Self) -> Self {
        let mut out = self.read();
        let names: std::collections::HashSet<String> =
            out.iter().map(|t| t.name().to_string()).collect();
        for t in other.read() {
            if !names.contains(t.name()) {
                out.push(t);
            }
        }
        Self::from_vec(out)
    }

    /// 只含只读工具的子集（Plan / Explore sub-agent 用）。返回独立副本。
    pub fn read_only(&self) -> Self {
        Self::from_vec(
            self.read()
                .into_iter()
                .filter(|t| t.definition().kind == ToolKind::ReadOnly)
                .collect(),
        )
    }

    /// Inline Edit 子集：读文件 + 写 patch，不含 shell / 子 agent / 检索。
    pub fn inline_edit(&self) -> Self {
        const ALLOW: &[&str] = &[
            "builtin:read_file",
            "builtin:apply_patch",
            "builtin:write_file",
            "builtin:edit_files",
            "builtin:lsp_symbol",
        ];
        Self::from_vec(
            self.read()
                .into_iter()
                .filter(|t| ALLOW.contains(&t.name()))
                .collect(),
        )
    }

    pub fn register(&mut self, tool: Arc<dyn Tool>) {
        match self.tools.write() {
            Ok(mut g) => g.push(tool),
            Err(poisoned) => poisoned.into_inner().push(tool),
        }
    }

    /// 用 `tools` 整体替换名字以 `prefix` 开头的工具（如 `mcp:github:`）；其它工具原位保留，
    /// 新工具追加到末尾。返回 `(added, removed)` 完整工具名，供 `McpToolsChanged` / 日志使用。
    /// `tools` 中不以 `prefix` 开头的项被拒绝（返回错误，表不变）。
    pub fn replace_namespace(
        &self,
        prefix: &str,
        tools: Vec<Arc<dyn Tool>>,
    ) -> AgentResult<(Vec<String>, Vec<String>)> {
        if let Some(bad) = tools.iter().find(|t| !t.name().starts_with(prefix)) {
            return Err(AgentError::Tool(format!(
                "replace_namespace({prefix:?}): tool {:?} is outside the namespace",
                bad.name()
            )));
        }
        let mut guard = match self.tools.write() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        let old: Vec<String> = guard
            .iter()
            .filter(|t| t.name().starts_with(prefix))
            .map(|t| t.name().to_string())
            .collect();
        let new: Vec<String> = tools.iter().map(|t| t.name().to_string()).collect();
        let added = new.iter().filter(|n| !old.contains(n)).cloned().collect();
        let removed = old.iter().filter(|n| !new.contains(n)).cloned().collect();
        guard.retain(|t| !t.name().starts_with(prefix));
        guard.extend(tools);
        Ok((added, removed))
    }

    pub fn definitions(&self) -> Vec<ToolDefinition> {
        self.read()
            .iter()
            .map(|t| with_intent_parameter(t.definition()))
            .collect()
    }

    pub fn get(&self, name: &str) -> Option<Arc<dyn Tool>> {
        self.read().into_iter().find(|t| t.name() == name)
    }

    /// 工具的副作用类别；未知工具返回 None（Loop 会以错误回灌）。
    pub fn kind_of(&self, name: &str) -> Option<ToolKind> {
        self.get(name).map(|t| t.definition().kind)
    }

    pub async fn invoke(
        &self,
        name: &str,
        arguments_json: &str,
        workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let tool = self
            .get(name)
            .ok_or_else(|| AgentError::Tool(format!("unknown tool: {name}")))?;
        tool.invoke(arguments_json, workspace).await
    }
}

/// 超限时保留头尾各半，并显式告知模型已截断；按 char 边界切分避免切坏 UTF-8。
pub fn truncate_output(s: String) -> String {
    truncate_output_with(s, MAX_TOOL_OUTPUT)
}

/// 同 [`truncate_output`]，但可指定预算。
///
/// runtime 的 spill 通道按 per-tool 预算调用它（见
/// `laji_runtime::side_spill::DELIVERABLE_INLINE_MAX_BYTES`）——否则 `side_inline_max_bytes`
/// 调大也会被 [`MAX_TOOL_OUTPUT`] 这个硬顶吃掉，交付物类工具的报告仍会被腰斩。
pub fn truncate_output_with(s: String, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s;
    }
    let half = max_bytes / 2;
    let head_end = floor_char_boundary(&s, half);
    let tail_start = ceil_char_boundary(&s, s.len() - half);
    let omitted = tail_start - head_end;
    format!(
        "{}\n\n[... {} bytes truncated; total {} bytes. Narrow the request (offset/limit, glob, max_results) to see more ...]\n\n{}",
        &s[..head_end],
        omitted,
        s.len(),
        &s[tail_start..]
    )
}

fn floor_char_boundary(s: &str, mut i: usize) -> usize {
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn ceil_char_boundary(s: &str, mut i: usize) -> usize {
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
}

/// 构造全部 core + universal builtin 工具实例（provider 与测试共用）。
pub fn builtin_tool_arcs(
    windows_shell: laji_core::WindowsShell,
    shell_guard: &laji_core::ShellGuardSection,
    tools_cfg: &laji_core::ToolsSection,
    read_limits: laji_core::ReadPageLimits,
) -> Vec<Arc<dyn Tool>> {
    let mut out: Vec<Arc<dyn Tool>> = vec![
        Arc::new(super::read_file::ReadFileTool::new(read_limits)),
        Arc::new(super::read_tool_artifact::ReadToolArtifactTool),
        Arc::new(super::list_dir::ListDirTool),
        Arc::new(super::glob::GlobTool),
        Arc::new(super::grep::GrepTool),
        // IDE 桥符号查询。历史上与代码索引一起由 `register_index_tools` 注册；
        // 索引下线后它不再依赖任何 indexer，因此并入 builtin 常驻集合。
        Arc::new(super::lsp_symbol::LspSymbolTool::new()),
        Arc::new(super::apply_patch::ApplyPatchTool),
        Arc::new(super::write_file::WriteFileTool),
        Arc::new(super::edit_files::EditFilesTool),
        Arc::new(super::delete_file::DeleteFileTool),
        Arc::new(super::rename_file::RenameFileTool),
        Arc::new(
            super::run_terminal::RunTerminalTool::new(windows_shell)
                .with_shell_guard(shell_guard.clone())
                .with_shell_timeouts(
                    tools_cfg.shell.resolved_default_timeout_ms(),
                    tools_cfg.shell.resolved_idle_prompt_timeout_ms(),
                ),
        ),
        Arc::new(super::update_todos::UpdateTodosTool),
        Arc::new(super::remember::RememberTool),
        Arc::new(super::remember::ForgetMemoryTool),
        Arc::new(super::remember::CorrectMemoryTool),
        Arc::new(super::subagent::SubagentTool),
        Arc::new(super::subagent::SpawnSubagentAliasTool),
        Arc::new(super::async_subagent::AsyncSubagentTool),
        Arc::new(super::subagent_control::WaitSubagentTool),
        Arc::new(super::subagent_control::ListSubagentsTool),
        Arc::new(super::subagent_control::CancelSubagentTool),
        Arc::new(super::subagent_control::SuspendSubagentTool),
        Arc::new(super::subagent_control::ResumeSubagentTool),
        Arc::new(super::subagent_control::SendSubagentTool),
        Arc::new(super::ask_questions::AskQuestionsTool),
        // Desktop runtime introspection. `app_probe` is read-only; `app_eval` /
        // `app_input` are Execute, so the policy engine gates them behind approval.
        Arc::new(super::app_probe::AppProbeTool),
        Arc::new(super::app_eval::AppEvalTool),
        Arc::new(super::app_input::AppInputTool),
    ];
    // 与前三个不同：这不是「Laji 自己的渲染层」，是真的去点别人的窗口。
    #[cfg(any(windows, target_os = "macos"))]
    out.push(Arc::new(super::computer_use::ComputerUseTool::new()));
    if tools_cfg.web.enabled {
        out.push(Arc::new(super::web_search::WebSearchTool::new(
            tools_cfg.web.clone(),
        )));
        out.push(Arc::new(super::web_fetch::WebFetchTool::new(
            tools_cfg.web.clone(),
        )));
    }
    if tools_cfg.lints.enabled {
        out.push(Arc::new(super::read_lints::ReadLintsTool::new(
            tools_cfg.lints.clone(),
        )));
        if tools_cfg.lints.fix_enabled {
            out.push(Arc::new(super::fix_lints::FixLintsTool::new(
                tools_cfg.lints.clone(),
            )));
        }
    }
    if tools_cfg.browser.enabled {
        out.push(Arc::new(super::browser::BrowserNavigateTool::new(
            tools_cfg.browser.clone(),
            tools_cfg.web.clone(),
        )));
        out.push(Arc::new(super::browser::BrowserSnapshotTool::new(
            tools_cfg.browser.clone(),
        )));
        out.push(Arc::new(super::browser::BrowserClickTool::new(
            tools_cfg.browser.clone(),
        )));
        out.push(Arc::new(super::browser::BrowserTypeTool::new(
            tools_cfg.browser.clone(),
        )));
    }
    if tools_cfg.image.enabled {
        out.push(Arc::new(super::generate_image::GenerateImageTool::new(
            tools_cfg.image.clone(),
        )));
    }
    if tools_cfg.video.enabled {
        out.push(Arc::new(super::generate_video::GenerateVideoTool::new(
            tools_cfg.video.clone(),
        )));
    }
    if tools_cfg.notebook.enabled {
        out.push(Arc::new(super::edit_notebook::EditNotebookTool));
    }
    if tools_cfg.archive.enabled {
        out.push(Arc::new(super::extract_archive::ExtractArchiveTool::new(
            tools_cfg.archive.clone(),
        )));
    }
    out
}

pub fn ok_output(output: String) -> ToolInvocationResult {
    let bytes = output.len() as u32;
    ToolInvocationResult {
        ok: true,
        output,
        output_bytes: bytes,
    }
}

pub fn err_output(msg: impl Into<String>) -> ToolInvocationResult {
    let output = msg.into();
    let bytes = output.len() as u32;
    ToolInvocationResult {
        ok: false,
        output,
        output_bytes: bytes,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_tools_require_an_intent() {
        let defs = ToolRegistry::builtin().definitions();
        let read = defs
            .iter()
            .find(|d| d.name == "builtin:read_file")
            .expect("read_file is a builtin");
        assert_eq!(read.parameters_schema["properties"]["intent"]["type"], "string");
        // 可选时模型会整段漏填（`run_terminal` 实测 12 次全漏），那批工具就裸在时间线上。
        assert!(read.parameters_schema["required"]
            .as_array()
            .is_some_and(|r| r.iter().any(|v| v == "intent")));
    }

    #[test]
    fn intent_is_required_once_and_keeps_existing_required_entries() {
        let def = with_intent_parameter(ToolDefinition {
            name: "builtin:sample".into(),
            description: "x".into(),
            parameters_schema: serde_json::json!({
                "type":"object",
                "properties":{"command":{"type":"string"}},
                "required":["command"]
            }),
            kind: ToolKind::Write,
        });
        let required = def.parameters_schema["required"].as_array().unwrap();
        assert_eq!(required.len(), 2);
        assert!(required.iter().any(|v| v == "command"));
        assert!(required.iter().any(|v| v == "intent"));
    }

    #[test]
    fn mcp_tool_definitions_are_left_untouched() {
        // MCP server 会严格校验入参，多带一个字段会被判非法，所以声明不能跟着注入。
        let def = with_intent_parameter(ToolDefinition {
            name: "mcp:github:search".into(),
            description: "x".into(),
            parameters_schema: serde_json::json!({"type":"object","properties":{}}),
            kind: ToolKind::ReadOnly,
        });
        assert!(def.parameters_schema["properties"]["intent"].is_null());
    }

    #[test]
    fn session_tools_from_includes_clarify_and_optional_todos() {
        let reg = ToolRegistry::builtin();
        let base = reg.session_tools_from(false);
        let names: Vec<String> = base.definitions().into_iter().map(|d| d.name).collect();
        assert_eq!(names.len(), 1);
        assert!(names.iter().any(|n| n == ASK_QUESTIONS_TOOL));

        let with_todos = reg.session_tools_from(true);
        assert_eq!(with_todos.definitions().len(), 2);
        assert!(with_todos.get(UPDATE_TODOS_TOOL).is_some());
    }

    #[test]
    fn union_deduplicates_by_name() {
        let reg = ToolRegistry::builtin();
        let a = reg.session_tools_from(false);
        let b = reg.read_only();
        let merged = a.union(&b);
        let names: Vec<String> = merged.definitions().into_iter().map(|d| d.name).collect();
        assert!(names.iter().any(|n| n == ASK_QUESTIONS_TOOL));
        assert!(names.iter().any(|n| n == "builtin:read_file"));
        assert_eq!(names.iter().filter(|n| *n == ASK_QUESTIONS_TOOL).count(), 1);
    }

    #[test]
    fn lazy_ask_surface_excludes_meta_and_duplicate_write_tools() {
        let reg = ToolRegistry::builtin();
        let slim = reg.lazy_ask_surface();
        let defs = slim.definitions();
        let names: Vec<_> = defs.iter().map(|d| d.name.as_str()).collect();
        assert!(names.contains(&"builtin:read_file"));
        assert!(names.contains(&"builtin:subagent"));
        assert!(!names.contains(&"builtin:spawn_subagent"));
        assert!(!names.contains(&"builtin:async_subagent"));
        assert!(!names.contains(&"builtin:remember"));
        assert!(!names.contains(&"builtin:ask_questions"));
        assert!(!names.contains(&"builtin:edit_files"));
        // Debug-only introspection must never be advertised on the sparse Ask surface.
        for name in APP_RUNTIME_TOOLS {
            assert!(!names.contains(name), "{name} leaked into lazy_ask_surface");
        }
        let desktop = cfg!(any(windows, target_os = "macos"));
        assert_eq!(names.contains(&COMPUTER_USE_TOOL), desktop);
        assert_eq!(names.len(), 18 + usize::from(desktop));
    }

    #[test]
    fn filter_by_providers_matches_builtin_and_plugin() {
        let reg = ToolRegistry::builtin();
        let filtered = reg.filter_by_providers(&["builtin".into()]);
        assert!(filtered.get("builtin:read_file").is_some());
        assert_eq!(filtered.definitions().len(), reg.definitions().len());
    }

    #[test]
    fn filter_by_preset_applies_allow_list() {
        let reg = ToolRegistry::builtin();
        let preset = laji_core::ResolvedPreset::from_config(&laji_core::CapabilityPreset {
            name: "ro".into(),
            tools_allow: vec!["builtin:read_*".into(), "builtin:list_dir".into()],
            ..Default::default()
        });
        let filtered = reg.filter_by_preset(&preset);
        assert!(filtered.get("builtin:read_file").is_some());
        assert!(filtered.get("builtin:write_file").is_none());
    }

    #[test]
    fn intersect_tool_names_accepts_patterns() {
        let mut reg = ToolRegistry::builtin();
        reg.register(Arc::new(NamedTool("mcp:recloud-platform:search_entities")));
        reg.register(Arc::new(NamedTool("mcp:pet-hands:look")));
        // 专家清单的 `mcp:*` + 短名（已归一化为 `builtin:*`）必须能同时命中。
        let kept = reg.intersect_tool_names(&[
            "mcp:*".to_string(),
            "builtin:read_file".to_string(),
        ]);
        assert!(kept.get("builtin:read_file").is_some());
        assert!(kept.get("builtin:write_file").is_none());
        assert!(kept.get("mcp:recloud-platform:search_entities").is_some());
        assert!(kept.get("mcp:pet-hands:look").is_some());
        assert_eq!(kept.definitions().len(), 3);
        // 单 server 前缀通配只放它自己的命名空间。
        let only_recloud = reg.intersect_tool_names(&["mcp:recloud-platform:*".to_string()]);
        assert!(only_recloud.get("mcp:recloud-platform:search_entities").is_some());
        assert!(only_recloud.get("mcp:pet-hands:look").is_none());
    }

    #[test]
    fn builtin_count_and_kinds() {
        let reg = ToolRegistry::builtin();
        // These counts are an invariant of the builtin set — bump them whenever tools are
        // added or removed. `codebase_search` / `find_symbol` were removed with the code
        // index (see docs/代码检索去索引化-设计与迁移.md); `lsp_symbol` moved into the
        // builtin set because it no longer needs an `Indexer`.
        // `generate_video` is a Write tool, so it only moves the two totals.
        let desktop = usize::from(cfg!(any(windows, target_os = "macos")));
        assert_eq!(reg.definitions().len(), 41 + desktop);
        assert_eq!(reg.read_only().definitions().len(), 26);
        assert_eq!(reg.kind_of("builtin:edit_files"), Some(ToolKind::Write));
        assert_eq!(reg.kind_of("builtin:run_terminal"), Some(ToolKind::Execute));
        assert_eq!(reg.kind_of("builtin:write_file"), Some(ToolKind::Write));
        assert_eq!(reg.kind_of(REMEMBER_TOOL), Some(ToolKind::Write));
        assert_eq!(reg.kind_of(UPDATE_TODOS_TOOL), Some(ToolKind::ReadOnly));
        assert_eq!(reg.kind_of(SUBAGENT_TOOL), Some(ToolKind::ReadOnly));
        assert_eq!(reg.kind_of(SPAWN_SUBAGENT_TOOL), Some(ToolKind::ReadOnly));
        assert_eq!(reg.kind_of("builtin:lsp_symbol"), Some(ToolKind::ReadOnly));
        assert_eq!(reg.kind_of("builtin:app_probe"), Some(ToolKind::ReadOnly));
        assert_eq!(reg.kind_of("builtin:app_eval"), Some(ToolKind::Execute));
        assert_eq!(reg.kind_of("builtin:app_input"), Some(ToolKind::Execute));
        // 桌面手在 macOS 和 Windows 注册；它必须走 Execute，否则会绕过审批链。
        #[cfg(any(windows, target_os = "macos"))]
        assert_eq!(reg.kind_of(COMPUTER_USE_TOOL), Some(ToolKind::Execute));
        assert_eq!(reg.kind_of("nope"), None);
        let no_sub = reg.without_subagents();
        assert_eq!(no_sub.definitions().len(), 32 + desktop);
        assert_eq!(no_sub.kind_of(SPAWN_SUBAGENT_TOOL), None);
        assert_eq!(no_sub.read_only().definitions().len(), 17);
    }

    #[test]
    fn filter_by_mcp_servers_keeps_builtin_and_selected_namespaces() {
        let mut reg = ToolRegistry::builtin();
        reg.register(Arc::new(NamedTool("mcp:github:search")));
        reg.register(Arc::new(NamedTool("mcp:gitlab:search")));
        let filtered = reg.filter_by_mcp_servers(&["github".into()]);
        assert!(filtered.get("builtin:read_file").is_some());
        assert!(filtered.get("mcp:github:search").is_some());
        assert!(filtered.get("mcp:gitlab:search").is_none());
    }

    #[test]
    fn filter_by_mcp_servers_empty_is_noop() {
        let mut reg = ToolRegistry::builtin();
        reg.register(Arc::new(NamedTool("mcp:a:x")));
        let before = reg.definitions().len();
        let filtered = reg.filter_by_mcp_servers(&[]);
        assert_eq!(filtered.definitions().len(), before);
    }

    struct NamedTool(&'static str);

    #[async_trait::async_trait]
    impl Tool for NamedTool {
        fn name(&self) -> &str {
            self.0
        }
        fn definition(&self) -> ToolDefinition {
            ToolDefinition {
                name: self.0.into(),
                description: String::new(),
                parameters_schema: serde_json::json!({"type":"object"}),
                kind: ToolKind::ReadOnly,
            }
        }
        async fn invoke(&self, _: &str, _: &Path) -> AgentResult<ToolInvocationResult> {
            Ok(ok_output(self.0.to_string()))
        }
    }

    #[test]
    fn clones_share_the_table_while_snapshots_are_detached() {
        let mut reg = ToolRegistry::builtin();
        reg.register(Arc::new(NamedTool("mcp:a:x")));
        reg.register(Arc::new(NamedTool("mcp:a:y")));
        reg.register(Arc::new(NamedTool("mcp:b:z")));
        let shared = reg.clone();
        let frozen = reg.snapshot();
        let n = reg.definitions().len();

        let (added, removed) = reg
            .replace_namespace(
                "mcp:a:",
                vec![
                    Arc::new(NamedTool("mcp:a:y")),
                    Arc::new(NamedTool("mcp:a:w")),
                ],
            )
            .unwrap();
        assert_eq!(added, vec!["mcp:a:w".to_string()]);
        assert_eq!(removed, vec!["mcp:a:x".to_string()]);
        assert!(
            shared.get("mcp:a:w").is_some(),
            "clone sees the replacement"
        );
        assert!(shared.get("mcp:a:x").is_none());
        assert!(
            shared.get("mcp:b:z").is_some(),
            "other namespaces untouched"
        );
        assert_eq!(shared.definitions().len(), n);
        assert!(
            frozen.get("mcp:a:x").is_some(),
            "snapshot keeps the old set"
        );
        assert!(frozen.get("mcp:a:w").is_none());

        // 命名空间外的工具被拒绝且表不变。
        assert!(reg
            .replace_namespace("mcp:a:", vec![Arc::new(NamedTool("mcp:b:q"))])
            .is_err());
        assert!(reg.get("mcp:b:q").is_none());
        // 清空命名空间。
        let (added, removed) = reg.replace_namespace("mcp:a:", vec![]).unwrap();
        assert!(added.is_empty());
        assert_eq!(removed.len(), 2);
        assert!(reg.get("mcp:a:w").is_none());
    }

    #[test]
    fn truncation_keeps_utf8_boundaries() {
        let s = "é".repeat(MAX_TOOL_OUTPUT);
        let t = truncate_output(s);
        assert!(t.contains("truncated"));
        assert!(t.len() < MAX_TOOL_OUTPUT + 256);
    }

    #[test]
    fn truncate_output_with_honours_custom_budget() {
        // 自定义预算必须真的生效：交付物类工具靠它把报告整段留在内联。
        let small = "x".repeat(1000);
        assert_eq!(truncate_output_with(small.clone(), 4096), small);

        let big = "y".repeat(10_000);
        let t = truncate_output_with(big, 2048);
        assert!(t.contains("truncated"));
        assert!(t.len() < 2048 + 256);
    }
}
