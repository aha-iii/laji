use std::path::Path;

use serde::Deserialize;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ManifestError {
    #[error("read manifest: {0}")]
    Io(#[from] std::io::Error),
    #[error("parse toml: {0}")]
    Toml(#[from] toml::de::Error),
    #[error("plugin.id is required")]
    MissingId,
    #[error("plugin.id invalid: {0}")]
    InvalidId(String),
    #[error("plugin.version is required")]
    MissingVersion,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct PluginManifest {
    pub plugin: PluginMeta,
    #[serde(default)]
    pub permissions: PluginPermissions,
    /// 安装前置：宿主在白名单里找安装器，插件不能自带下载地址。
    #[serde(default)]
    pub dependencies: Vec<DependencyRequirement>,
    #[serde(default)]
    pub contributions: PluginContributions,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct PluginMeta {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub min_laji: String,
    #[serde(default)]
    pub description: String,
}

/// manifest `[[dependencies]]`
///
/// `id` 必须命中宿主 `host-deps` 白名单。清单里**没有** URL / 版本号 / 安装命令：
/// 让插件仓库的一句话决定装什么包，等于把供应链交给它；与 AstrBot 的
/// `MODULE_TO_DIST` 是同一条原则——宿主只认自己实现过、写过验证逻辑的安装器。
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct DependencyRequirement {
    /// 宿主已知的依赖 id（如 `cua-driver`）。
    pub id: String,
    /// false = 缺了也能装，只是对应能力降级；缺省视为必需。
    #[serde(default = "required_default")]
    pub required: bool,
}

fn required_default() -> bool {
    true
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq, Eq)]
pub struct PluginPermissions {
    #[serde(default)]
    pub network: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq, Eq)]
pub struct PluginContributions {
    #[serde(default)]
    pub skills: Vec<SkillContribution>,
    #[serde(default)]
    pub mcp: Vec<McpContribution>,
    #[serde(default)]
    pub rules: Vec<RuleContribution>,
    /// P2: Desktop workbench panel (manifest only until UI Host lands).
    #[serde(default)]
    pub workbench: Vec<WorkbenchContribution>,
    /// P2: Context Plane extra layer (manifest only).
    #[serde(default)]
    pub context_layers: Vec<ContextLayerContribution>,
    /// Static system prompt extension sections（`slot = extension`）。
    #[serde(default)]
    pub prompt_sections: Vec<PromptSectionContribution>,
    /// P2: Expert persona packs (manifest only).
    #[serde(default)]
    pub experts: Vec<ExpertContribution>,
    /// 插件声明的外部命令工具（`plugin:<id>:<tool_id>`）。
    #[serde(default)]
    pub tools: Vec<ToolContribution>,
    /// 插件声明的 capability preset（合并进运行时 preset 解析）。
    #[serde(default)]
    pub presets: Vec<PresetContribution>,
    /// P2: Retrieval Plane backend（manifest 解析；runtime 执行待接线）。
    #[serde(default)]
    pub retrieval_backends: Vec<RetrievalBackendContribution>,
    /// Run 生命周期 Hook（`pre_tool_use` 等）；由 runtime `HookRunner` 加载。
    #[serde(default)]
    pub hooks: Vec<HookContribution>,
    /// 只读订阅 RunEvent 模式（如 `tool.*`）；由 runtime `EventSubscriberRegistry` 加载。
    #[serde(default)]
    pub event_subscriptions: Vec<EventSubscriptionContribution>,
    /// 长驻外部程序（桌宠 / 托盘 / 后台服务）；宿主 supervisor 托管其生命周期。
    #[serde(default)]
    pub apps: Vec<AppContribution>,
    /// 内嵌独立客户端产物：解盘后可脱离宿主单独启动，不挂宿主生命周期。
    #[serde(default)]
    pub standalone: Vec<StandaloneContribution>,
}

/// manifest `[[contributions.apps]]`
///
/// 与 `tools` / `hooks` 区别：这是**长驻**进程，不是一次调用。`command` 中的
/// `${plugin}` 指向插件目录，`${env:NAME}` 取环境变量；二者由宿主展开。
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct AppContribution {
    pub id: String,
    #[serde(default)]
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub workdir: String,
    /// false = 装了但需用户手动启动；默认 true。
    #[serde(default = "default_app_autostart")]
    pub autostart: bool,
}

fn default_app_autostart() -> bool {
    true
}

/// manifest `[[contributions.standalone]]`
///
/// 内嵌独立客户端产物：安装时解到插件目录之外的应用目录，登记可执行入口，
/// 可脱离宿主单独启动。`dir` 支持 `${platform}` 占位，由宿主展开。
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct StandaloneContribution {
    pub id: String,
    #[serde(default)]
    pub name: String,
    /// 包内产物根目录（相对插件目录）。
    pub dir: String,
    /// 相对 `dir` 的可执行入口；留空按平台探测。
    #[serde(default)]
    pub entry: String,
    /// darwin / darwin-arm64 / win32-x64 / *；留空 = 全平台。
    #[serde(default)]
    pub platform: String,
    /// Launchpad 磁贴图标名；缺省由宿主按插件回退。
    #[serde(default)]
    pub icon: String,
    #[serde(default)]
    pub args: Vec<String>,
}

/// manifest `[[contributions.retrieval_backends]]`
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct RetrievalBackendContribution {
    pub id: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
}

/// manifest `[[contributions.hooks]]`
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct HookContribution {
    pub event: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    /// 单次 Hook 进程墙钟上限（毫秒）；默认 5000。
    #[serde(default = "default_hook_timeout_ms")]
    pub timeout_ms: u64,
}

fn default_hook_timeout_ms() -> u64 {
    5000
}

/// manifest `[[contributions.event_subscriptions]]`
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct EventSubscriptionContribution {
    /// 如 `tool.*`、`run.status`、`*`。
    #[serde(default)]
    pub patterns: Vec<String>,
    /// 可选：外部命令处理事件 JSON（P2；v1 仅注册模式供内置 subscriber 使用）。
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default = "default_hook_timeout_ms")]
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct SkillContribution {
    pub path: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct McpContribution {
    pub name: String,
    #[serde(default)]
    pub transport: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct RuleContribution {
    pub path: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct WorkbenchContribution {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub entry: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct ContextLayerContribution {
    pub id: String,
    pub path: String,
    /// 数字越小越靠前；默认 100。
    #[serde(default = "default_layer_priority")]
    pub priority: i32,
}

fn default_layer_priority() -> i32 {
    100
}

/// manifest `[[contributions.prompt_sections]]`
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct PromptSectionContribution {
    pub id: String,
    pub path: String,
    /// 仅支持 `extension`（v1）。
    #[serde(default = "default_prompt_section_slot")]
    pub slot: String,
    #[serde(default = "default_layer_priority")]
    pub priority: i32,
    /// 空 = 所有允许 Extension slot 的 profile。
    #[serde(default)]
    pub profiles: Vec<String>,
    /// 0 = 使用 runtime 默认 4096。
    #[serde(default)]
    pub max_chars: usize,
}

fn default_prompt_section_slot() -> String {
    "extension".to_string()
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct ExpertContribution {
    pub id: String,
    pub path: String,
}

/// 外部命令工具：`CommandTool` 在 workspace 外进程执行，stdin 传 JSON 参数。
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct ToolContribution {
    pub id: String,
    #[serde(default)]
    pub description: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub parameters_schema: serde_json::Value,
    /// `read_only` | `write` | `execute`（默认 execute）。
    #[serde(default)]
    pub kind: String,
    /// 调用超时（毫秒）；默认 120_000。
    #[serde(default = "default_tool_timeout_ms")]
    pub timeout_ms: u64,
}

fn default_tool_timeout_ms() -> u64 {
    120_000
}

/// 插件 preset：Run 创建时可引用 `plugin:<plugin.id>/<preset.id>` 或合并后的名字。
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct PresetContribution {
    pub id: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub extends: String,
    #[serde(default)]
    pub loop_backend: String,
    #[serde(default)]
    pub tool_providers: Vec<String>,
    #[serde(default)]
    pub tools_allow: Vec<String>,
    #[serde(default)]
    pub tools_deny: Vec<String>,
    #[serde(default)]
    pub approval_mode: String,
}

pub fn parse_manifest(text: &str) -> Result<PluginManifest, ManifestError> {
    let manifest: PluginManifest = toml::from_str(text)?;
    validate(&manifest)?;
    Ok(manifest)
}

pub fn parse_manifest_file(path: &Path) -> Result<PluginManifest, ManifestError> {
    let text = std::fs::read_to_string(path)?;
    parse_manifest(&text)
}

fn validate(m: &PluginManifest) -> Result<(), ManifestError> {
    let id = m.plugin.id.trim();
    if id.is_empty() {
        return Err(ManifestError::MissingId);
    }
    if !id.contains('.') || id.len() > 128 {
        return Err(ManifestError::InvalidId(id.to_string()));
    }
    if m.plugin.version.trim().is_empty() {
        return Err(ManifestError::MissingVersion);
    }
    for ps in &m.contributions.prompt_sections {
        if ps.id.trim().is_empty() {
            return Err(ManifestError::InvalidId(
                "prompt_sections.id required".into(),
            ));
        }
        if ps.slot.trim().eq_ignore_ascii_case("extension") {
            continue;
        }
        return Err(ManifestError::InvalidId(format!(
            "prompt_sections.slot must be extension, got {}",
            ps.slot
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tools_and_presets_contributions() {
        let text = r#"
[plugin]
id = "com.example.harness"
name = "Harness Demo"
version = "1.0.0"

[[contributions.tools]]
id = "hello"
description = "Say hello"
command = "node"
args = ["tools/hello.js"]
kind = "read_only"

[[contributions.presets]]
id = "minimal"
loop_backend = "standard"
tool_providers = ["builtin"]
tools_allow = ["builtin:read_*"]
"#;
        let m = parse_manifest(text).expect("parse");
        assert_eq!(m.contributions.tools.len(), 1);
        assert_eq!(m.contributions.tools[0].id, "hello");
        assert_eq!(m.contributions.presets.len(), 1);
        assert_eq!(m.contributions.presets[0].tool_providers, vec!["builtin"]);
    }

    #[test]
    fn parses_apps_contribution() {
        let text = r#"
[plugin]
id = "com.example.pet"
name = "Pet"
version = "1.0.0"

[[contributions.apps]]
id = "pet"
name = "Desk Pet"
command = "${plugin}/pet.exe"
args = ["--silent"]
workdir = "${plugin}"

[[contributions.apps]]
id = "tray"
command = "${env:LAJI_HOME}/tray.exe"
autostart = false
"#;
        let m = parse_manifest(text).expect("parse");
        assert_eq!(m.contributions.apps.len(), 2);
        assert_eq!(m.contributions.apps[0].id, "pet");
        assert!(m.contributions.apps[0].autostart);
        assert_eq!(m.contributions.apps[0].args, vec!["--silent"]);
        assert!(!m.contributions.apps[1].autostart);
    }

    #[test]
    fn parses_dependency_requirements() {
        // 插件只能点名宿主白名单里的 id；`required` 缺省是必需，漏写字段不等于可选。
        let text = r#"
[plugin]
id = "com.example.hands"
name = "Hands"
version = "1.0.0"

[[dependencies]]
id = "cua-driver"

[[dependencies]]
id = "optional-thing"
required = false
"#;
        let m = parse_manifest(text).expect("parse");
        assert_eq!(m.dependencies.len(), 2);
        assert_eq!(m.dependencies[0].id, "cua-driver");
        assert!(m.dependencies[0].required);
        assert_eq!(m.dependencies[1].id, "optional-thing");
        assert!(!m.dependencies[1].required);
    }

    #[test]
    fn treats_absent_dependencies_as_empty() {
        let text = r#"
[plugin]
id = "com.example.plain"
name = "Plain"
version = "1.0.0"
"#;
        let m = parse_manifest(text).expect("parse");
        assert!(m.dependencies.is_empty());
    }

    #[test]
    fn parses_multi_contribution_manifest() {
        // demo 套装已移出 packs；多贡献解析用等价内联清单盯住。
        let text = r#"
[plugin]
id = "com.example.demo-assistant"
name = "Demo Assistant Bundle"
version = "1.0.0"

[[contributions.skills]]
path = "skills/demo-meeting-prep/SKILL.md"

[[contributions.rules]]
path = "rules/demo-workshop.mdc"
"#;
        let m = parse_manifest(text).expect("demo manifest");
        assert_eq!(m.plugin.id, "com.example.demo-assistant");
        assert_eq!(m.contributions.skills.len(), 1);
        assert_eq!(m.contributions.rules.len(), 1);
    }
}
