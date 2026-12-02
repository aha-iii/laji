use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::error::{AgentError, AgentResult};

/// 本地数据目录；daemon 与 CLI 共用。
///
/// | 平台 | 默认 | 覆盖 |
/// |------|------|------|
/// | Unix | `~/.local/share/laji` | `LAJI_DATA_DIR` |
/// | Windows | `%LOCALAPPDATA%\laji`（目录 ACL 仅当前用户） | 同上 |
pub fn data_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("LAJI_DATA_DIR") {
        return PathBuf::from(dir);
    }
    user_data_root().join("laji")
}

/// 配置目录；与数据目录同根（Unix `~/.local/share/laji`，Windows `%LOCALAPPDATA%\laji`），
/// `LAJI_CONFIG_DIR` 覆盖。
pub fn config_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("LAJI_CONFIG_DIR") {
        return PathBuf::from(dir);
    }
    user_data_root().join("laji")
}

/// 运行期文件（socket / 端点文件）目录：`$XDG_RUNTIME_DIR/laji`，否则 `data_dir()/run`。
/// Windows 通常没有 `XDG_RUNTIME_DIR`，落到 `%LOCALAPPDATA%\laji\run`。
pub fn runtime_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("XDG_RUNTIME_DIR") {
        return PathBuf::from(dir).join("laji");
    }
    data_dir().join("run")
}

/// Unix socket 路径；Windows 上仅作为常量存在（不会被绑定），端点发现走 `transport::endpoint_file_path`。
pub fn socket_path() -> PathBuf {
    runtime_dir().join("daemon.sock")
}

/// mens0 内嵌 SQLite（与 `mens0d` 默认布局一致：`data/memory/mens0.db`）。
pub fn mens0_db_path() -> PathBuf {
    data_dir().join("memory").join("mens0.db")
}

pub fn state_db_path() -> PathBuf {
    data_dir().join("state.db")
}

/// 代码索引库；与 `state.db` 分离，可整体删除重建。
pub fn index_db_path() -> PathBuf {
    data_dir().join("index.db")
}

pub fn pid_path() -> PathBuf {
    data_dir().join("daemon.pid")
}

pub fn config_file_path() -> PathBuf {
    config_dir().join("config.toml")
}

/// 审计日志（JSONL，append-only）：工具调用、审批、终态；不含 API key 与模型正文。
pub fn audit_log_path() -> PathBuf {
    data_dir().join("audit.jsonl")
}

/// Agent ↔ 模型交互 debug 日志目录；每会话一个 `<session_root>.jsonl`。
pub fn model_interactions_dir() -> PathBuf {
    data_dir().join("model-interactions")
}

/// Unix：`$HOME/.local/share`（无 HOME 时 `/tmp/.local/share`）。
#[cfg(not(windows))]
fn user_data_root() -> PathBuf {
    std::env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/tmp"))
        .join(".local/share")
}

/// Windows：`%LOCALAPPDATA%`，缺失时 `%USERPROFILE%\AppData\Local`，再缺失时 `%TEMP%`。
/// 不用 `HOME`：Windows 上通常未设置，且 `/tmp/.local/share` 会落到当前盘根目录。
#[cfg(windows)]
fn user_data_root() -> PathBuf {
    if let Ok(dir) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(dir);
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        return PathBuf::from(profile).join("AppData").join("Local");
    }
    std::env::temp_dir()
}

/// `~/.config/laji/config.toml` 结构。
///
/// ```toml
/// [model]
/// provider = "openai_compatible"     # openai_compatible | anthropic
/// model_id = "gpt-4o-mini"
/// base_url = ""                      # 空 = 官方地址
///
/// [permissions]
/// mode = "ask"                       # ask | auto | read_only | plan；CreateRun 可覆盖
/// allow = ["shell:cargo *", "shell:git status", "tool:builtin:apply_patch"]
/// deny  = ["shell:git push *"]
///
/// [runtime]                          # 见 RuntimeSection：并行工具、子 agent 预算
/// max_parallel_tools = 2
/// max_subagent_depth = 2
/// [runtime.stream]                   # StreamRun / run_terminal 体积上限（见 StreamSection）
///
/// [daemon]
/// audit_log = true                   # 写 audit.jsonl
/// listen = "auto"                    # auto | unix | tcp | pipe；见 DaemonSection
/// tcp_bind = "127.0.0.1:0"           # listen = tcp 时的回环绑定地址；端口 0 = 随机
/// spawn_timeout_ms = 10000           # CLI / IDE 拉起 daemon 后等待其可连接的上限
///
/// [tools.shell]
/// windows = "powershell"             # Windows 上 run_terminal 使用的 shell：powershell | cmd
/// default_timeout_ms = 120000        # run_terminal 默认墙钟超时；0 = 120s
/// idle_prompt_timeout_ms = 45000     # 检测到 OAuth/密码等交互等待后，无新输出超过此毫秒则强杀；0 = 45s
///
/// [tools.shell_guard]
/// enforce_dedicated_file_tools = true  # 拒绝 shell 替代 read_file/grep/glob；默认 true
/// allow_piped_reads = true             # 含顶屑管道的读语句放行（cat f | grep p）；默认 true
///
/// [[mcp.servers]]
/// name = "github"                    # 工具名前缀：mcp:github:<tool>
/// command = "npx"
/// args = ["-y", "@modelcontextprotocol/server-github"]
/// env = { GITHUB_TOKEN = "${GITHUB_TOKEN}" }   # ${VAR} 从 daemon 环境展开
/// kind = "execute"                   # execute | write | read_only：该 server 所有工具的默认副作用类别
/// trust_annotations = false          # true 时 tools/list 的 readOnlyHint 可把单个工具降为只读
/// timeout_ms = 60000                 # 单次 tools/call 上限
///
/// [context]                          # 见 ContextSection：分层 token 预算与对话压缩
/// total_tokens = 32000
/// compact_at_tokens = 0
///
/// [index]                            # 见 IndexSection：代码索引
/// enabled = true
/// embeddings = false
///
/// [rag]                              # 见 RagSection：Retrieval Plane 编排
/// enabled = true
/// backends = ["code", "memory"]
///
/// [capabilities]
/// default_preset = "feature-dev"       # CreateRun 未指定 preset 时使用；空 = 无 preset
/// default_loop_backend = "standard"    # Loop 后端 id；空 = standard
/// default_tool_providers = ["builtin", "mcp", "index", "plugin"]  # daemon 组装 ToolRegistry 的顺序
///
/// [[capabilities.presets]]
/// name = "read-only-probe"
/// loop_backend = "standard"            # 可选：覆盖 Loop 后端
/// tool_providers = ["builtin"]          # 可选：Run 内再过滤工具来源
/// description = "只读探查：检索与读文件，无 shell / 写操作"
/// tools_allow = ["builtin:read_*", "builtin:list_dir", "builtin:glob", "builtin:grep", "mcp:*"]
/// approval_mode = "read_only"
///
/// [[capabilities.presets]]
/// name = "shell-probe"
/// description = "只读 + run_terminal：探查构建/测试输出，无写操作"
/// tools_allow = ["builtin:read_*", "builtin:list_dir", "builtin:glob", "builtin:grep", "builtin:run_terminal", "mcp:*"]
/// approval_mode = "read_only"
///
/// [[capabilities.presets]]
/// name = "feature-dev"
/// description = "常规开发：全 builtin + MCP，禁止 force push"
/// tools_deny = ["shell:git push --force", "shell:git push -f *"]
/// approval_mode = "ask"
/// ```
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AgentConfigFile {
    #[serde(default)]
    pub model: ModelSection,
    #[serde(default)]
    pub permissions: PermissionsSection,
    /// `[security]`：安全闸门（受保护路径、硬拒、供应链、外发…）。
    #[serde(default)]
    pub security: SecuritySection,
    #[serde(default)]
    pub capabilities: CapabilitiesSection,
    #[serde(default)]
    pub daemon: DaemonSection,
    #[serde(default)]
    pub mcp: McpSection,
    #[serde(default)]
    pub context: ContextSection,
    #[serde(default)]
    pub memory: MemorySection,
    #[serde(default)]
    pub index: IndexSection,
    #[serde(default)]
    pub rag: RagSection,
    #[serde(default)]
    pub tools: ToolsSection,
    #[serde(default)]
    pub runtime: RuntimeSection,
    #[serde(default)]
    pub planner: PlannerSection,
    /// `[hints]`：行为提示档位（todo 等）。只声明意图，裁决见 `HintPolicy`。
    #[serde(default)]
    pub hints: HintsSection,
}

pub use crate::governance::{CapabilitiesSection, CapabilityPreset};

/// 审批等待上限的硬上限（秒）= 5 分钟。配置写更大也只按这个值走。
pub const APPROVAL_TIMEOUT_MAX_SECS: u32 = 300;

/// `[runtime]`：Agent Loop 的并发与子 agent 预算。
///
/// ```toml
/// [runtime]
/// max_parallel_tools = 2          # 同一轮内连续只读工具调用的最大并发数；1 = 全部串行
/// max_subagent_depth = 2          # 子 agent 递归深度上限：根 Run 深度 0，达到上限的 Run 不注册 spawn_subagent
/// subagent_max_turns = 15         # 子 Run 的模型轮次上限（spawn_subagent 的 max_turns 参数可下调，不能上调）
/// subagent_max_tool_calls = 200   # 子 Run 的工具调用上限
/// subagent_max_wall_seconds = 600   # 子 Run 的墙钟上限（秒）；0 = 取父 Run 剩余时间
/// turn_start_timeout_secs = 120      # 轮次开始前上下文装配（记忆同步 + 检索 + 提示词）的墙钟上限（秒）；超时即让该 Run 失败，0 = 不超时
/// run_stall_timeout_secs = 1800      # 假死看门狗：Executing 的 Run 连续这么久没有任何事件 → 标记 Failed；0 = 关闭看门狗
/// approval_timeout_secs = 300        # 审批等待上限（秒）：超过这么久没人处理 → 按拒绝收尾；最多 300（5 分钟）；0 = 只用本 Run 的墙钟预算
/// tool_timeout_secs = 120            # 通用工具墙钟上限（仅覆盖无自带预算的快速工具；子 agent 控制工具与 run_terminal 豁免）；超时以 ok=false 回灌模型；0 = 不超时
/// model_connect_timeout_secs = 120   # 模型流建立超时；超时走 fallback/重试链；0 = 不超时
/// memory_sync_timeout_secs = 30      # 开 run 时记忆同步超时；超时仅告警不失败；0 = 不超时
/// max_concurrent_runs = 4            # 根 Run 并发上限；超限自动入 daemon 队列，终态自动放行；0 = 不限制
/// subagent_max_output_tokens = 8192  # 子 Run 的单次模型输出上限（token）；0 = 沿用父 Run 的 max_output_tokens
/// max_detached_subagents_per_parent = 4  # 单父 Run 同时 detached 子 agent 上限；0 = 不限制
///
/// [runtime.subagent]
/// worktree_dir = ".laji/worktrees"   # isolation=worktree 时相对 workspace 的路径
/// sandbox = "none"                    # none | linux_bwrap | windows_job | docker_exec
/// remote_backend = "local"            # isolation=remote 时的 RuntimeBackend id：local | docker | k8s（占位）
/// docker_image = "alpine:3.20"        # remote_backend=docker 时容器镜像
/// session_tool_cache = true             # 同一会话内缓存只读 / MCP 工具结果；写操作或 shell 成功后失效
/// session_tool_cache_max_entries = 512  # 每个 (workspace, session_root) 最多缓存条目数
/// read_content_cache = true             # L2：同 workspace 内 read_file 按 (path,mtime,offset,limit) 复用
/// read_content_cache_max_entries = 1024 # 每个 workspace 最多 L2 条目数
///
/// [runtime.stream]
/// max_event_bytes = 4194304           # 单条 RunEvent JSON；0 = 默认 4MiB
/// max_terminal_delta_bytes = 65536    # 单次 ToolOutputDelta；0 = 64KiB
/// max_terminal_stream_bytes = 2097152 # run_terminal 单 call 流式累计；0 = 2MiB
/// max_terminal_line_bytes = 65536     # 单行读缓冲；0 = 64KiB
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct RuntimeSection {
    pub max_parallel_tools: u32,
    pub max_subagent_depth: u32,
    pub subagent_max_turns: u32,
    pub subagent_max_tool_calls: u32,
    /// 子 Run 的墙钟上限（秒）；0 = 取父 Run 剩余时间。
    pub subagent_max_wall_seconds: u32,
    /// 轮次开始前上下文装配（memory sync + retrieval + prompt）的墙钟上限（秒）。
    /// 超时 → 该 Run 带 `run_failed` 错误失败（错误串含 stage），
    /// 避免子 Run 创建后永远停在 EXECUTING、父 Run 只能反复 `wait_subagent` 超时。
    /// 0 = 不超时（沿用旧行为）。
    pub turn_start_timeout_secs: u32,
    /// 假死看门狗：`Created` / `Executing` 的 Run 连续这么久没有任何事件（无 delta、
    /// 无工具事件、无状态变化）→ 标记 Failed 并补终态事件，唤醒一直 wait 的父 Run。
    /// 覆盖 turn_start 兜底管不到的段（spawn panic、同步存储锁死、流静默断连）。
    /// 0 = 关闭看门狗。
    pub run_stall_timeout_secs: u32,
    /// 审批等待上限（秒）：进入待审批后超过这么久没人处理 → daemon 按拒绝收尾
    /// （`approval_flow.rs` 的 deadline 分支）。与本 Run 的墙钟预算取**较小值**，
    /// 墙钟更早到点时仍按墙钟走。
    ///
    /// 上限 [`APPROVAL_TIMEOUT_MAX_SECS`]（5 分钟）—— 待审批卡上的倒计时口径
    /// 就是它（daemon 把剩余秒数随 `ApprovalRequested` 发给界面）。
    /// 0 = 只用本 Run 的墙钟预算（旧行为）。
    pub approval_timeout_secs: u32,
    /// 通用工具调用的墙钟上限（秒）；超时以 `ok=false` 回灌模型（可自我修正），不杀 Run。
    ///
    /// **只覆盖「无自带预算」的快速工具**（read_file / grep / glob / 索引 / MCP 等）。
    /// 以下两类自带预算、**豁免**本项（外层重复设限会把正常长任务掐死）：
    /// - 子 agent 控制工具（`builtin:subagent` / `wait_subagent` / …）——
    ///   墙钟归 `subagent_max_wall_seconds`，假死归 stall 看门狗；
    /// - `builtin:run_terminal` —— 归 `[tools.shell].default_timeout_ms`
    ///   与模型可传的 `timeout_ms`（≤600s）。
    ///
    /// 0 = 关闭通用超时。
    pub tool_timeout_secs: u32,
    /// 模型流建立（`chat_stream` 发出请求到返回流）的墙钟上限（秒）；超时按可重试
    /// 模型失败走既有 fallback/重试链。0 = 不超时。
    pub model_connect_timeout_secs: u32,
    /// 开 run 时的 `memory.sync_workspace` 墙钟上限（秒）。同步调用挪到
    /// `spawn_blocking` 执行：超时不失败 Run（记忆同步是尽力而为），仅记 warn。
    /// 0 = 不超时。
    pub memory_sync_timeout_secs: u32,
    /// 根 Run 并发执行上限；达到上限后新 Run 进入 daemon 内 FIFO 队列，
    /// 任一活跃 Run 到达终态自动放行队首。子 agent（Subagent kind）不占名额。
    /// `CreateRunRequest.start_held = true` 强制入队（UI 排队语义）。
    /// 0 = 不限制（回退旧行为）。
    pub max_concurrent_runs: u32,
    /// 子 Run 的单次模型输出上限（token），独立于父 Run；0 = 沿用父 Run 的 `max_output_tokens`。
    pub subagent_max_output_tokens: u32,
    /// 单父 Run 同时 detached 子 agent 上限；0 = 不限制。
    pub max_detached_subagents_per_parent: u32,
    /// `run_stop` Hook `followup` 最大次数；0 = 不 Grind 续跑。
    pub max_grind_followups: u32,
    /// 执行层沙箱：`none` | `linux_bwrap` | `macos_seatbelt` | `windows_job` | `docker_exec`。
    ///
    /// **对主 Run 与子 Run 同时生效**；子 Run 可用 `[runtime.subagent].sandbox` 覆盖。
    /// 默认按平台选（见 `default_sandbox_mode`）。
    ///
    /// `windows_job` 只约束进程树、**不约束文件系统**；隔离不可用时策略层会自动
    /// 收紧到 fail-closed（工作区外写入逐次确认），不会假装有边界。
    #[serde(default = "default_sandbox_mode")]
    pub sandbox: String,
    #[serde(default)]
    pub subagent: SubagentRuntimeSection,
    pub session_tool_cache: bool,
    pub session_tool_cache_max_entries: u32,
    pub read_content_cache: bool,
    pub read_content_cache_max_entries: u32,
    #[serde(default)]
    pub stream: crate::stream_limits::StreamSection,
}

/// `[runtime.subagent]`：隔离、沙箱与远端 backend。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct SubagentRuntimeSection {
    /// worktree 根目录（相对 workspace）；默认 `.laji/worktrees`。
    pub worktree_dir: String,
    /// `none` | `linux_bwrap` | `macos_seatbelt` | `windows_job` | `docker_exec`。
    ///
    /// **空串 = 继承 `[runtime].sandbox`**（默认）。留空是刻意的：主 Run 与子 Run
    /// 应共用同一个边界，否则「主 Run 无隔离、子 Run 有」会让隔离形同虚设。
    pub sandbox: String,
    /// `RuntimeBackend` 插件 id；空 = `isolation=remote` 不可用。
    pub remote_backend: String,
    /// `remote_backend = docker` 时使用的镜像。
    pub docker_image: String,
}

impl Default for SubagentRuntimeSection {
    fn default() -> Self {
        Self {
            worktree_dir: ".laji/worktrees".into(),
            sandbox: String::new(),
            remote_backend: String::new(),
            docker_image: "alpine:3.20".into(),
        }
    }
}

/// 默认沙箱：按平台选**当下真能用的隔离**，而不是看起来体面却不管用的档。
///
/// - Linux：`linux_bwrap`（内核级文件系统边界）；
/// - macOS：`macos_seatbelt`（Seatbelt profile，写范围限于工作区）；
/// - 其他（Windows）：`docker_exec`——容器是这些平台上唯一现成的真实隔离。
///
/// `windows_job` 不再作为默认：它只约束进程树、**不约束文件系统**，当默认会让用户
/// 以为有沙箱。任一档不可用时 adapter 都会降级，策略层随即收紧到 fail-closed：
/// 降级是可见的，而不是静默地无边界。
fn default_sandbox_mode() -> String {
    if cfg!(target_os = "linux") {
        "linux_bwrap".into()
    } else if cfg!(target_os = "macos") {
        "macos_seatbelt".into()
    } else {
        "docker_exec".into()
    }
}

/// `[security].shell_allowlist` 的默认表：纯查询与本地构建类首词。
///
/// 刻惫不含 `docker` / `kubectl` / `terraform` 这类能操作工作区外资源的命令。
/// 它只豁免「判不出写目标」的确认，**不豁免**已检出的越界路径。
///
/// 公开是为了让 `laji-security` 的运行时默认与这里同源，避免两份默认表漂移。
pub fn default_shell_allowlist() -> Vec<String> {
    [
        "ls", "dir", "pwd", "where", "which", "whoami", "date", "git", "cargo", "npm", "pnpm",
        "yarn", "bun", "node", "python", "python3", "pip", "uv", "go", "dotnet", "mvn", "gradle",
        "rustc", "npx", "make", "cmake", "tsc",
    ]
    .iter()
    .map(|s| (*s).to_string())
    .collect()
}

impl SubagentRuntimeSection {
    pub fn sandbox_linux_bwrap(&self) -> bool {
        self.sandbox.trim().eq_ignore_ascii_case("linux_bwrap")
    }

    pub fn sandbox_windows_job(&self) -> bool {
        self.sandbox.trim().eq_ignore_ascii_case("windows_job")
    }

    pub fn sandbox_docker_exec(&self) -> bool {
        self.sandbox.trim().eq_ignore_ascii_case("docker_exec")
    }
}

impl RuntimeSection {
    /// 审批等待上限，已按硬上限收敛（秒）；0 = 只用本 Run 的墙钟预算。
    pub fn approval_timeout_capped(&self) -> u32 {
        self.approval_timeout_secs.min(APPROVAL_TIMEOUT_MAX_SECS)
    }
}

impl Default for RuntimeSection {
    fn default() -> Self {
        Self {
            max_parallel_tools: 2,
            max_subagent_depth: 2,
            subagent_max_turns: 15,
            subagent_max_tool_calls: 200,
            subagent_max_wall_seconds: 600,
            turn_start_timeout_secs: 120,
            run_stall_timeout_secs: 1800,
            // 审批等待：默认与上限同值（5 分钟）—— 没人处理就按拒绝收尾，不让待审批卡
            // 拖半小时。
            approval_timeout_secs: APPROVAL_TIMEOUT_MAX_SECS,
            tool_timeout_secs: 120,
            model_connect_timeout_secs: 120,
            memory_sync_timeout_secs: 30,
            max_concurrent_runs: 4,
            subagent_max_output_tokens: 8192,
            max_detached_subagents_per_parent: 4,
            max_grind_followups: 3,
            sandbox: default_sandbox_mode(),
            subagent: SubagentRuntimeSection::default(),
            session_tool_cache: true,
            session_tool_cache_max_entries: 512,
            read_content_cache: true,
            read_content_cache_max_entries: 1024,
            stream: crate::stream_limits::StreamSection::default(),
        }
    }
}

impl RuntimeSection {
    /// StreamRun / 终端流式输出预算（解析 0 = 内置默认）。
    pub fn stream_limits(&self) -> crate::stream_limits::StreamLimits {
        crate::stream_limits::StreamLimits::from_section(&self.stream)
    }

    /// 结构性校验：并发数与百分比必须在可用范围内。
    pub fn validate(&self) -> AgentResult<()> {
        if self.max_parallel_tools == 0 {
            return Err(AgentError::Other(
                "[runtime].max_parallel_tools must be >= 1".into(),
            ));
        }
        if self.subagent_max_turns == 0 || self.subagent_max_tool_calls == 0 {
            return Err(AgentError::Other(
                "[runtime].subagent_max_turns and subagent_max_tool_calls must be >= 1".into(),
            ));
        }
        Ok(())
    }
}

/// `[planner]`：Plan 模式规划后端；默认 `local` = 本地 Loop + `ModelClient`。
///
/// ```toml
/// [planner]
/// backend = "local"                    # local | cursor
///
/// [planner.cursor]
/// api_key_env = "CURSOR_API_KEY"
/// api_base = "https://api.cursor.com"
/// repo_url = "https://github.com/org/repo"   # 可选；空 = no-repo agent，仅用 prompt 内本地上下文
/// starting_ref = "main"
/// model_id = ""                        # 空 = Cursor 账号默认
/// mode = "plan"                        # Cursor API mode：plan | agent
/// auto_create_pr = false
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct PlannerSection {
    pub backend: PlannerBackendKind,
    pub cursor: CursorCloudSection,
}

/// 向后兼容别名。
pub type CursorPlannerSection = CursorCloudSection;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PlannerBackendKind {
    #[default]
    Local,
    Cursor,
}

/// Cursor Cloud Agents API 连接项；`[planner.cursor]` 与 `[model.cursor]` 共用字段。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CursorModelParam {
    /// 参数名，如 `optimize_for`（`auto-smart`）、`fast`（`composer-2`）。
    pub id: String,
    pub value: String,
}

/// Cursor Cloud Agents API 连接项；`[planner.cursor]` 与 `[model.cursor]` 共用字段。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct CursorCloudSection {
    /// 非空时优先于 `api_key_env` 指向的环境变量（仅本地测试；勿提交版本库）。
    pub api_key: String,
    pub api_key_env: String,
    pub api_base: String,
    pub repo_url: String,
    pub starting_ref: String,
    pub model_id: String,
    /// Cursor Cloud Agents API `mode` 字段；规划场景用 `plan`，对话模型用 `agent`。
    pub mode: String,
    pub auto_create_pr: bool,
    /// `model.id = default` / `auto-smart` 时的 `model.params`（Cursor Router / Auto）。
    #[serde(default)]
    pub model_params: Vec<CursorModelParam>,
    /// `model.id = composer-*` 时的 `model.params`（如 `fast=true`）。
    #[serde(default)]
    pub composer_params: Vec<CursorModelParam>,
}

impl Default for PlannerSection {
    fn default() -> Self {
        Self {
            backend: PlannerBackendKind::Local,
            cursor: CursorPlannerSection::default(),
        }
    }
}

impl Default for CursorCloudSection {
    fn default() -> Self {
        Self {
            api_key: String::new(),
            api_key_env: "CURSOR_API_KEY".into(),
            api_base: "https://api.cursor.com".into(),
            repo_url: String::new(),
            starting_ref: "main".into(),
            model_id: String::new(),
            mode: "plan".into(),
            auto_create_pr: false,
            model_params: default_auto_smart_params(),
            composer_params: default_composer_fast_params(),
        }
    }
}

fn default_composer_fast_params() -> Vec<CursorModelParam> {
    vec![CursorModelParam {
        id: "fast".into(),
        value: "true".into(),
    }]
}

fn default_auto_smart_params() -> Vec<CursorModelParam> {
    vec![CursorModelParam {
        id: "optimize_for".into(),
        value: "balanced".into(),
    }]
}

fn default_model_cursor_section() -> CursorCloudSection {
    CursorCloudSection {
        mode: "agent".into(),
        model_id: "composer-2.5".into(),
        model_params: default_auto_smart_params(),
        composer_params: default_composer_fast_params(),
        ..CursorCloudSection::default()
    }
}

impl PlannerSection {
    pub fn validate(&self) -> AgentResult<()> {
        Ok(())
    }
}

/// `[tools]`：builtin 工具的平台相关选项。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ToolsSection {
    pub shell: ShellSection,
    pub shell_guard: ShellGuardSection,
    /// Chat / Code 面均可见的通用工具（联网、lint 等）；见 `[tools.web]` / `[tools.lints]`。
    pub web: WebToolsSection,
    pub lints: LintsToolsSection,
    pub browser: BrowserToolsSection,
    pub image: ImageToolsSection,
    /// 视频生成；见 `[tools.video]`。
    #[serde(default)]
    pub video: VideoToolsSection,
    /// Code 面 notebook 编辑；见 `[tools.notebook]`。
    pub notebook: NotebookToolsSection,
    /// 归档解压；见 `[tools.archive]`。
    #[serde(default)]
    pub archive: ArchiveToolsSection,
}

impl Default for ToolsSection {
    fn default() -> Self {
        Self {
            shell: ShellSection::default(),
            shell_guard: ShellGuardSection::default(),
            web: WebToolsSection::default(),
            lints: LintsToolsSection::default(),
            browser: BrowserToolsSection::default(),
            image: ImageToolsSection::default(),
            video: VideoToolsSection::default(),
            notebook: NotebookToolsSection::default(),
            archive: ArchiveToolsSection::default(),
        }
    }
}

/// `[tools.web]`：`builtin:web_search` / `builtin:web_fetch` 后端与限额。
///
/// ```toml
/// [tools.web]
/// enabled = true                    # false = 不注册联网 builtin
/// search_provider = "auto"          # auto | searxng | bocha | brave | tavily | duckduckgo
/// search_providers = []             # 显式兜底链（非空时优先于 search_provider）
///                                   # 例：["bocha", "brave", "duckduckgo"]
/// fetch_timeout_ms = 15000          # 单次 HTTP 墙钟上限（毫秒）
/// max_response_bytes = 524288       # fetch 响应体上限（字节）；0 = 用默认 512 KiB
/// # Brave 订阅 Token；空则读环境变量 BRAVE_SEARCH_API_KEY / BRAVE_API_KEY
/// brave_api_key = ""
/// # 博查 AI 搜索（国内直连）；空则读环境变量 BOCHA_API_KEY
/// bocha_api_key = ""
/// # Tavily（海外）；空则读环境变量 TAVILY_API_KEY
/// tavily_api_key = ""
/// # 自建 SearXNG（如 http://192.168.1.10:8080，需启用 json format）；空则读 SEARXNG_BASE_URL
/// searxng_base_url = ""
/// ```
///
/// `auto` 路由（引擎见 `crate::websearch`）：按 凭据可用性 从
/// searxng → bocha → brave → tavily → duckduckgo 依次入链，链式兜底
/// （报错/空结果即换下一个）。显式单值保持旧行为（失败不兜底）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct WebToolsSection {
    /// false 时不向 Run 暴露 `web_search` / `web_fetch`。
    pub enabled: bool,
    /// `auto`：按凭据可用性组链（searxng → bocha → brave → tavily → duckduckgo）。
    pub search_provider: String,
    /// 显式兜底链；非空时优先于 `search_provider`。
    pub search_providers: Vec<String>,
    pub fetch_timeout_ms: u64,
    /// 0 = 512 KiB。
    pub max_response_bytes: usize,
    /// 可选；未设时读 `BRAVE_SEARCH_API_KEY` / `BRAVE_API_KEY`。
    pub brave_api_key: String,
    /// 可选；未设时读 `BOCHA_API_KEY`。
    pub bocha_api_key: String,
    /// 可选；未设时读 `TAVILY_API_KEY`。
    pub tavily_api_key: String,
    /// 可选；未设时读 `SEARXNG_BASE_URL`。
    pub searxng_base_url: String,
}

impl Default for WebToolsSection {
    fn default() -> Self {
        Self {
            enabled: true,
            search_provider: "auto".into(),
            search_providers: Vec::new(),
            fetch_timeout_ms: 15_000,
            max_response_bytes: 512 * 1024,
            brave_api_key: String::new(),
            bocha_api_key: String::new(),
            tavily_api_key: String::new(),
            searxng_base_url: String::new(),
        }
    }
}

/// `[tools.lints]`：`builtin:read_lints` / `builtin:fix_lints` 行为。
///
/// ```toml
/// [tools.lints]
/// enabled = true           # false = 不注册 read_lints / fix_lints
/// fix_enabled = true       # false = 仅 read_lints
/// max_items = 40           # 单次工具返回条数上限
/// prefer_ide_bridge = true # true：优先 IDE 桥 /diagnostics；false：仅桥（无则报错）
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct LintsToolsSection {
    pub enabled: bool,
    pub fix_enabled: bool,
    pub max_items: usize,
    pub prefer_ide_bridge: bool,
}

impl Default for LintsToolsSection {
    fn default() -> Self {
        Self {
            enabled: true,
            fix_enabled: true,
            max_items: 40,
            prefer_ide_bridge: true,
        }
    }
}

/// `[tools.browser]`：内置 Browser 工具（IDE 桥 Webview；无桥时 navigate 回退 web_fetch）。
///
/// ```toml
/// [tools.browser]
/// enabled = true
/// timeout_ms = 20000
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct BrowserToolsSection {
    pub enabled: bool,
    pub timeout_ms: u64,
}

impl Default for BrowserToolsSection {
    fn default() -> Self {
        Self {
            enabled: true,
            timeout_ms: 20_000,
        }
    }
}

/// `[tools.image]`：`builtin:generate_image`（OpenAI Images API）。
///
/// ```toml
/// [tools.image]
/// enabled = true
/// provider = "openai"              # 目前仅 openai
/// model = "dall-e-3"
/// output_subdir = ".laji/generated"  # workspace 相对目录
/// api_key = ""                     # 空则读 OPENAI_API_KEY
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ImageToolsSection {
    pub enabled: bool,
    pub provider: String,
    pub model: String,
    pub output_subdir: String,
    pub api_key: String,
}

impl Default for ImageToolsSection {
    fn default() -> Self {
        Self {
            enabled: true,
            provider: "openai".into(),
            model: "dall-e-3".into(),
            output_subdir: ".laji/generated".into(),
            api_key: String::new(),
        }
    }
}

/// `[tools.video]`：`builtin:generate_video`（OpenRouter 异步视频 job）。
///
/// ```toml
/// [tools.video]
/// enabled = true
/// base_url = "https://openrouter.ai"   # 空 = 官方地址
/// model = ""                          # 必填：视频模型 slug，如 google/veo-3
/// output_subdir = ".laji/generated"    # workspace 相对目录
/// api_key = ""                        # 空则读 OPENROUTER_API_KEY
/// timeout_secs = 600                  # 提交 + 轮询的总墙钟上限
/// poll_interval_secs = 5              # 轮询间隔
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct VideoToolsSection {
    pub enabled: bool,
    pub base_url: String,
    pub model: String,
    pub output_subdir: String,
    pub api_key: String,
    pub timeout_secs: u64,
    pub poll_interval_secs: u64,
}

impl Default for VideoToolsSection {
    fn default() -> Self {
        Self {
            enabled: true,
            base_url: "https://openrouter.ai".into(),
            model: String::new(),
            output_subdir: ".laji/generated".into(),
            api_key: String::new(),
            timeout_secs: 600,
            poll_interval_secs: 5,
        }
    }
}

/// `[tools.notebook]`：`builtin:edit_notebook`（Jupyter .ipynb 单元格编辑）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct NotebookToolsSection {
    pub enabled: bool,
}

impl Default for NotebookToolsSection {
    fn default() -> Self {
        Self { enabled: true }
    }
}

/// `[hints]`：**行为提示**（system prompt 里的行为指引段 + 与其配套的 builtin 工具）。
///
/// 与 `[tools]` 的区别：`[tools]` 管的是「工具后端能不能用」，`[hints]` 管的是
/// 「要不要主动提示模型去做某类行为」。todo 属于后者 —— 它既是工具也是行为契约，
/// 关掉必须**同时**移除工具与提示词段，否则模型拿着工具却收不到指引，或反过来收到
/// 指引却没有工具可调（历史缺陷：「创建了 todo 但没卡片」）。
///
/// 本结构只声明意图，裁决在 [`crate::domain::HintPolicy`]；两处消费（工具表 / 提示词
/// 注册表）共用同一份裁决，故配置与提示词不可能错配。
///
/// ```toml
/// [hints.todos]
/// mode = "auto"     # off | auto | always；缺省 auto
/// min_steps = 3     # 仅 auto 档生效：少于该步数不建清单
/// ```
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct HintsSection {
    pub todos: TodosHintSection,
}

/// `[hints.todos]`：`builtin:update_todos` 与 `# Task list` 段的开关与档位。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct TodosHintSection {
    pub mode: HintMode,
    /// `auto` 档的步数门槛。`0`/`1` 等价于「任何多步任务都建清单」。
    pub min_steps: u8,
}

impl Default for TodosHintSection {
    fn default() -> Self {
        // auto + 3：两步的小改（改文件 + 跑构建）不再建清单，这是大多数噪音的来源。
        // 对齐 deepagents 0.7 「从默认栈移除」的方向，但保留 UI 进度能力，故不用 off。
        Self {
            mode: HintMode::Auto,
            min_steps: 3,
        }
    }
}

/// 行为提示档位。三档而非布尔：`off` 与 `always` 之间需要一个「按任务复杂度决定」的
/// 中间态，否则只能二选一 —— 要么简单任务全程噪音，要么长重构失去进度可见性。
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum HintMode {
    /// 完全不注入：工具不进表，提示词段不渲染。
    Off,
    /// 按任务复杂度决定（由 `min_steps` 门槛给出）。默认档。
    #[default]
    Auto,
    /// 始终注入，并保留基础档的强指令全文（含「关清单单独一轮」的 UI 协议）。
    Always,
}

impl HintMode {
    /// 配置里写错的值不 panic，退回默认档 —— 配置错误不应让 Run 起不来。
    pub fn parse_lossy(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "off" | "false" | "disabled" | "none" => Self::Off,
            "always" | "on" | "true" | "enabled" => Self::Always,
            _ => Self::Auto,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Auto => "auto",
            Self::Always => "always",
        }
    }

    /// 是否需要渲染提示词段 / 暴露工具。
    pub fn is_enabled(self) -> bool {
        !matches!(self, Self::Off)
    }
}

/// `[tools.shell_guard]`：`run_terminal` 是否拒绝 cat/sed/grep 等读文件/搜内容命令。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ShellGuardSection {
    /// 为 true 时，**首动词**是纯读/搜动词的语句拒绝或改写为 `read_file` / `grep` / `glob`。
    ///
    /// 判定只看语句首动词：`npx tsc … | Select-Object -First 40` 是构建（放行），
    /// `Get-Content f | Select-Object -First 40` 是读（改写为 `read_file`）。
    pub enforce_dedicated_file_tools: bool,
    /// 为 true 时，**含顶屑管道的读语句**放行走 shell（如 `cat f | grep p`）；默认 true。
    ///
    /// 为 false 时，连管道读也按 `enforce_dedicated_file_tools` 处理（更严格）。
    pub allow_piped_reads: bool,
}

impl Default for ShellGuardSection {
    fn default() -> Self {
        Self {
            enforce_dedicated_file_tools: true,
            allow_piped_reads: true,
        }
    }
}

/// `[tools.shell]`：`builtin:run_terminal` 的 shell 选择。
///
/// ```toml
/// [tools.shell]
/// windows = "powershell"   # powershell（默认）| cmd；仅 Windows 生效，Unix 固定 `sh -lc`
/// default_timeout_ms = 120000
/// idle_prompt_timeout_ms = 45000
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ShellSection {
    pub windows: String,
    /// `run_terminal` 默认墙钟超时（毫秒）；0 = 120_000。
    pub default_timeout_ms: u64,
    /// 输出暗示 OAuth/密码等交互等待时，无新字节超过此毫秒则强杀；0 = 45_000。
    pub idle_prompt_timeout_ms: u64,
}

impl Default for ShellSection {
    fn default() -> Self {
        Self {
            windows: "powershell".into(),
            default_timeout_ms: 0,
            idle_prompt_timeout_ms: 0,
        }
    }
}

impl ShellSection {
    pub fn resolved_default_timeout_ms(&self) -> u64 {
        if self.default_timeout_ms == 0 {
            120_000
        } else {
            self.default_timeout_ms
        }
    }

    pub fn resolved_idle_prompt_timeout_ms(&self) -> u64 {
        if self.idle_prompt_timeout_ms == 0 {
            45_000
        } else {
            self.idle_prompt_timeout_ms
        }
    }
}

/// Windows 上 `run_terminal` 的宿主 shell。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum WindowsShell {
    /// `powershell.exe -NoProfile -NonInteractive -Command`（Windows PowerShell 5.1，所有 Windows 自带）。
    #[default]
    PowerShell,
    /// `cmd.exe /D /S /C`。
    Cmd,
}

impl ShellSection {
    /// 解析 `windows`；非法值是配置错误（不静默回退）。
    pub fn windows_shell(&self) -> AgentResult<WindowsShell> {
        match self.windows.trim().to_ascii_lowercase().as_str() {
            "powershell" | "pwsh" => Ok(WindowsShell::PowerShell),
            "cmd" => Ok(WindowsShell::Cmd),
            other => Err(AgentError::Other(format!(
                "[tools.shell].windows must be powershell|cmd, got {other:?}"
            ))),
        }
    }
}

/// 上下文注入策略：控制首轮「少给 / 懒给 / 先剪再发」。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ContextInjectionMode {
    /// 竞品对齐默认：不预灌 repo map / snippets；规则按路径懒加载；每轮 query 前 snip。
    #[default]
    Lazy,
    /// 旧行为：首轮尽量灌满 L1/L3 与全量 alwaysApply 规则。
    Full,
}

/// pre-query 阶段对 tool result 做 extractive/prune 的时机（LLM 摘要前的确定性剪枝）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum PreQueryToolCompress {
    /// 默认：context 压力（compact_at_* / pressure_ratio）或 history 层超阈时才剪。
    #[default]
    Pressure,
    /// 旧 lazy 行为：每轮 pre_query_maintenance 都 extractive/prune（热区仍豁免）。
    Always,
    /// pre-query 不剪；完整 LLM compact 路径仍会剪。
    Off,
}

/// `[context.media]`：Vision 附件预算（与 L2 `attachments_tokens` 分离，单位：字节/张数）。
///
/// ```toml
/// [context.media]
/// max_images = 8                      # 单条 user 消息最多几张图
/// max_bytes_per_image = 4194304       # 4 MiB；与 Desktop preview 对齐
/// max_total_image_bytes = 12582912    # 单条消息所有 image 合计
/// paste_subdir = ".laji/paste"       # 粘贴落盘目录（相对 workspace）
/// detect_paths_in_prompt = true       # Claude Code 式：prompt 内图片路径自动 promote
/// caption_on_attach = true            # attach 时把尺寸/字节/caption 落 `.laji/media/`
/// downsample_max_edge = 1024          # 压缩时远端图先缩到长边 ≤ 此值；0 = 关闭 T1
/// downsample_jpeg_quality = 85
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct MediaSection {
    pub max_images: u32,
    pub max_bytes_per_image: u64,
    pub max_total_image_bytes: u64,
    pub paste_subdir: String,
    pub detect_paths_in_prompt: bool,
    /// attach 时给每张图落一份元数据（尺寸/字节/sha），压缩时用于精确降级。
    pub caption_on_attach: bool,
    /// 视频抽帧用的 ffmpeg 路径；空 = 自动查找（PATH → imageio_ffmpeg）。
    pub ffmpeg: String,
    /// 每条视频抽多少帧（1..=24）。
    pub video_frames: usize,
    /// 抽帧长边上限；0 = 1280。
    pub video_frame_max_edge: u32,
    /// 压缩分级的 T1 档：长边缩到此值以内；`0` = 跳过降采样直接进 T2/T3。
    pub downsample_max_edge: u32,
    pub downsample_jpeg_quality: u8,
}

impl Default for MediaSection {
    fn default() -> Self {
        Self {
            max_images: 8,
            max_bytes_per_image: 4 * 1024 * 1024,
            max_total_image_bytes: 12 * 1024 * 1024,
            paste_subdir: ".laji/paste".into(),
            detect_paths_in_prompt: true,
            caption_on_attach: true,
            ffmpeg: String::new(),
            video_frames: 6,
            video_frame_max_edge: 1280,
            downsample_max_edge: 1024,
            downsample_jpeg_quality: 85,
        }
    }
}

impl MediaSection {
    pub fn to_limits(&self) -> crate::MediaLimits {
        crate::MediaLimits {
            max_images: self.max_images as usize,
            max_bytes_per_image: self.max_bytes_per_image as usize,
            max_total_image_bytes: self.max_total_image_bytes as usize,
        }
    }
}

/// `[model.vision_fallback]`：非 Vision 模型遇到 Image parts 时的策略。
///
/// ```toml
/// [model.vision_fallback]
/// mode = "reject"           # reject | caption | path_only
/// caption_profile = "fast"  # mode=caption 时必填：[[model.profiles]] 名
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct VisionFallbackSection {
    pub mode: crate::VisionFallbackMode,
    pub caption_profile: String,
}

impl Default for VisionFallbackSection {
    fn default() -> Self {
        Self {
            mode: crate::VisionFallbackMode::Reject,
            caption_profile: String::new(),
        }
    }
}

/// `[tools.archive]`：`builtin:extract_archive` 解压上限。
///
/// ```toml
/// [tools.archive]
/// enabled = true
/// max_extracted_bytes = 52428800   # 50 MiB
/// max_extracted_files = 500
/// extract_subdir = ".laji/extract"
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ArchiveToolsSection {
    pub enabled: bool,
    pub max_extracted_bytes: u64,
    pub max_extracted_files: u32,
    pub extract_subdir: String,
}

impl Default for ArchiveToolsSection {
    fn default() -> Self {
        Self {
            enabled: true,
            max_extracted_bytes: 50 * 1024 * 1024,
            max_extracted_files: 500,
            extract_subdir: ".laji/extract".into(),
        }
    }
}

/// `[context]`：system prompt 分层预算（L0–L4）与对话压缩阈值。
///
/// 单位均为 **token**（按 4 字符 ≈ 1 token 折算成字符预算；精确计数在模型侧）。
/// 各层先受自身上限约束，再按 L0 → L4 顺序从 `total_tokens` 中扣减：靠前的层优先级高。
///
/// ```toml
/// [context]
/// injection_mode = "lazy"           # lazy（默认）| full
/// pre_turn_snip = true              # 每轮 chat 前剪 stale 只读 tool 链（lazy 默认开）
/// total_tokens = 12000              # lazy 默认较紧；full 可设 32000
/// rules_tokens = 2000               # `.laji/rules/` 合计上限；full 可 6000
/// memory_tokens = 1000            # L0 记忆；lazy 默认 1000
/// session_memory_tokens = 1500    # 跨 session 摘要注入预算；0 = 关
/// session_memory_max_sessions = 8 # 注入的 session 条数上限（按 session_root 去重）
/// session_memory_auto_remember = true # Run 完成时 upsert 情景摘要表（供跨 session 线索）；不再写 .laji/memory.md
/// repo_map_tokens = 0             # 恒为 0：repo map 生成路径随代码索引一并移除；显式 @Folder 仍会注入目录骨架
/// attachments_tokens = 10000      # L2 显式附件（--file / @path）合计
/// attachment_file_tokens = 3000   # L2 单个附件上限；超出只注入头部
/// open_files_tokens = 300         # lazy 默认 300；full 可 2000；0 = 只列路径
/// selection_tokens = 4000         # L2 编辑器选区（ContextHints.selections）合计；超出的选区只列位置
/// snippets_tokens = 0             # lazy 默认关；full 可 4000
/// snippet_count = 0               # lazy 默认 0
/// history_summary_tokens = 3000   # L4 对话压缩摘要的输出上限
/// snapshot_entries = 8              # lazy 默认 8；full 可 40+
/// git_status_lines = 8              # lazy 默认 8；0 = 不注入 git 状态
/// skip_unchanged_dynamic = true     # lazy：续轮 dynamic 未变则不重发 [Context] user
/// slim_tool_schema = true           # lazy：非常用 builtin 不发 description；read/grep/glob/shell 等保留短说明
/// prompt_phase_split = true         # Code 面：工具环用 code_tool_loop profile；纯文本跳用 code_user_final
/// text_only_after_terminal_tool = true  # 策略拒绝/审批拒绝后下一跳 tools=[] + 终局 profile
/// compact_send_tool_schemas = false # LLM 摘要压缩时不附带 agent tool JSON（省 token；略减与下轮 cache 前缀一致度）
/// pre_query_maintenance = true      # 每轮 query 前 collapse stale reads（无 LLM）
/// pre_query_tool_compress = "pressure"  # pressure（默认）| always | off — pre-query 阶段 extractive/prune 时机
/// pre_query_compact_history_tokens = 0  # history 层超此值则尝试 LLM 摘要压缩；0=关（默认）。
///                                  # 注意：勿设小值——它会绕过 pressure 闸，history 略超即每轮改写
///                                  # 消息序列，直接打断 provider 前缀缓存（实测 44%→命中崩塌）
/// compact_at_tokens = 0            # 绝对 token 触发线；0 = 关闭（默认，由 compact_pressure_ratio 决定）。非 0 时受「比例 × 窗口」封顶
/// compact_at_messages = 0          # 消息条数触发线；0 = 关闭（默认）
/// compact_keep_recent_turns = 6     # 压缩时保留最近多少个 assistant 轮次原文
///                                   # （图片计入预算后会略早触发压缩，窗口相应放宽）
/// read_min_limit = 80               # 文件在 offset 后仍有剩余时，模型 limit 下限（行）；0 = 不上抬
/// read_max_chars_per_path = 200000  # 每 session 每 path 最多累计读入字符数；0 = 不熔断
/// read_page_max_chars = 24000       # 单次 read_file 写入模型的字符顶；0 = 仅行 limit
/// side_spill_threshold_bytes = 32768 # Side(MCP/shell/web) 超过则落盘 .laji/tool-results/；0 = 默认 32KiB
/// side_spill_preview_bytes = 2048    # spill 后进模型的预览字节；0 = 默认 2KiB
/// side_inline_max_bytes = 32768      # Side 未 spill 时进模型上限；0 = 默认 32KiB
/// confirm_before_edit = false        # true：写类工具前要求目标 path 已在 Coverage（Page/Cite）
/// compact_tool_output_chars = 1200 # 送入摘要前单条工具输出的截断长度（字符，保头尾）
/// compact_pressure_ratio = 0.80   # 占 model max_context 比例触发；0 = 仅 compact_at_tokens
/// prune_before_compact = true     # 压缩前先确定性剪枝超长 tool result
/// prune_tool_result_chars = 0     # 0 = 与 compact_tool_output_chars 相同
/// collapse_stale_reads = true     # 同 path 的旧 read_file 结果折叠
/// compact_overflow_aggressive = true # API overflow 时允许压到 keep_recent_turns=1
/// caveman_enabled = false           # 压缩前对 assistant 文本做确定性 tier 缩写
/// personalized_repo_map = true      # open_files / explicit_paths 加权 repo map
/// async_compact_enabled = false     # 后台 LLM 摘要（turn 间隙完成）
/// extractive_tool_output_enabled = true   # 超长 tool result 先 extractive 选行（保 path/符号）
/// extractive_tool_output_trigger_chars = 0  # 0 = 2 × compact_tool_output_chars
/// compact_on_milestone = false      # 写/shell 成功后下一 query 尝试 LLM 摘要。
///                                   # 默认关：里程碑压缩绕过 pressure 闸且改写 history，破坏前缀缓存；
///                                   # 压缩统一由 compact_pressure_ratio（接近窗口上限）触发
/// summary_validate_paths = true     # 摘要后校验 path 覆盖并附 recovery 块
/// envelope_dynamic_as_first_user = true   # static system + [Context] user（prompt cache 友好）
/// query_refine_clarify = true         # LLM 判定严重歧义时以澄清问题结束 Run（Plan / 子 Run 跳过）
/// default_tool_surface = "code"       # CreateRun tool_surface=0 时 daemon 回退；客户端「智能」仍走 intent 路由
/// prompt_profiles_path = ""           # overlay TOML：覆盖 [routes] / [profiles.*]（schema 同 crates/laji-system-prompt/profiles/builtin.toml）
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ContextSection {
    /// lazy：少给 / 懒加载 / 先剪再发；full：旧版 eager 注入。
    pub injection_mode: ContextInjectionMode,
    /// 每轮 `chat_stream` 前对 history 做只读 tool 链 snip（lazy 默认 true）。
    pub pre_turn_snip: bool,
    /// lazy：续轮 `[Context]` 内容 fingerprint 未变则从 model 请求中省略（store 仍保留）。
    pub skip_unchanged_dynamic: bool,
    /// lazy：发往模型的 tool schema 精简；选型 builtin（read/grep/glob/shell 等）仍保留短 description。
    pub slim_tool_schema: bool,
    /// Code 面按 model call 切换 static profile（`code_tool_loop` / `code_user_final`）。
    pub prompt_phase_split: bool,
    /// 工具结果被策略/审批终止后，下一跳仅纯文本（无 tools）。
    pub text_only_after_terminal_tool: bool,
    /// 为 true 时 compaction LLM 请求仍附带全量 tool schema。
    pub compact_send_tool_schemas: bool,
    /// 每轮 query 前同步 collapse stale reads（无 LLM）；extractive/prune 见 `pre_query_tool_compress`。
    pub pre_query_maintenance: bool,
    /// pre-query 阶段 extractive/prune 时机：`pressure`（默认）| `always` | `off`。
    pub pre_query_tool_compress: PreQueryToolCompress,
    /// history 层 token 超过则尝试 LLM 摘要（续轮）；0 = 仅 compact_at_* 触发。
    pub pre_query_compact_history_tokens: u32,
    pub total_tokens: u32,
    pub rules_tokens: u32,
    pub memory_tokens: u32,
    /// L0：同 workspace 最近 chat session 结构化摘要（跨 Agent）；0 = 不注入。
    pub session_memory_tokens: u32,
    /// 注入 session 摘要条数上限。
    pub session_memory_max_sessions: u32,
    /// Run 完成时把 session 摘要一行写入 `<workspace>/.laji/memory.md`。
    pub session_memory_auto_remember: bool,
    /// **当前恒为 0 且不生效**：repo map 的生成路径已随代码索引一并移除。
    ///
    /// 注意：repo map 本身**不依赖索引** —— Aider 的 repo map 由 tree-sitter 按需生成、
    /// 不落任何持久库。本仓库与索引的绑定属**历史实现耦合**，不是必然。若要恢复，
    /// 应做成模型显式调用的工具（如 `builtin:repo_map`），**不可**放回 `turn_start` 前置路径。
    pub repo_map_tokens: u32,
    pub attachments_tokens: u32,
    pub attachment_file_tokens: u32,
    pub open_files_tokens: u32,
    pub selection_tokens: u32,
    /// L2：工作区 diagnostics 合计；0 = 不注入。
    pub diagnostics_tokens: u32,
    /// L2：终端快照合计；0 = 不注入。
    pub terminal_tokens: u32,
    pub snippets_tokens: u32,
    pub snippet_count: u32,
    pub history_summary_tokens: u32,
    pub snapshot_entries: u32,
    pub git_status_lines: u32,
    /// 绝对 token 触发线（估算，字节÷4）。`0` = 关闭（默认）。
    ///
    /// 窗口已知时受 `compact_pressure_ratio × max_context_tokens` 封顶，
    /// 避免大模型上过早触发、小窗口上溢出。
    pub compact_at_tokens: u32,
    /// 消息条数触发线。`0` = 关闭（默认）。与窗口无关，仅作碎消息护栏。
    pub compact_at_messages: u32,
    pub compact_keep_recent_turns: u32,
    /// 文件在 offset 后仍有剩余时，模型 `limit` 的下限（行）。`0` = 不上抬。
    pub read_min_limit: u32,
    /// 每 session 每 path 最多累计读入字符数。`0` = 不熔断。
    pub read_max_chars_per_path: u32,
    /// 单次 `read_file` 写入模型的字符顶。`0` = 仅行 limit。
    pub read_page_max_chars: u32,
    /// Side 输出超过此字节数则全文写入 `.laji/tool-results/`。`0` = 32KiB。
    pub side_spill_threshold_bytes: u32,
    /// spill 后进模型的预览字节。`0` = 2KiB。
    pub side_spill_preview_bytes: u32,
    /// Side 未 spill 时进模型的字节顶。`0` = 32KiB。
    pub side_inline_max_bytes: u32,
    /// 写类工具执行前校验 Coverage（Page/Cite）。默认关，避免破坏无人值守 job。
    pub confirm_before_edit: bool,
    pub compact_tool_output_chars: u32,
    /// 上一轮 prompt token 占模型上下文比例超过即压缩；0 = 不按比例触发。
    pub compact_pressure_ratio: f32,
    /// 压缩前对超长 tool result 做 head/tail 剪枝（无 LLM）。
    pub prune_before_compact: bool,
    /// 剪枝阈值（字符）；0 = 使用 `compact_tool_output_chars`。
    pub prune_tool_result_chars: u32,
    /// 同一 path 多次 read_file 只保留最新 tool result。
    pub collapse_stale_reads: bool,
    /// API 返回 context overflow 时是否允许压到 `compact_keep_recent_turns=1`。
    pub compact_overflow_aggressive: bool,
    /// 压缩前对压缩区内 assistant 正文做确定性缩写（无 LLM）。
    pub caveman_enabled: bool,
    /// repo map 对 `open_files` / `explicit_paths` 等 seed 路径加权排序。
    /// **当前不生效**：repo map 已下线，见 `repo_map_tokens`。
    pub personalized_repo_map: bool,
    /// true：LLM 摘要异步于 turn 间隙；pre 阶段（prune/collapse/caveman）仍同步。
    pub async_compact_enabled: bool,
    /// 压缩前对超长 tool result 做 extractive 选行（代码域；零 LLM）。
    pub extractive_tool_output_enabled: bool,
    /// extractive 触发阈值（字符）；0 = 2 × `compact_tool_output_chars`。
    pub extractive_tool_output_trigger_chars: u32,
    /// 写/shell 类 tool 成功后，下一 query 在 plan 允许时尝试 LLM 摘要。
    pub compact_on_milestone: bool,
    /// LLM 摘要后校验 path 是否在 transcript 中出现，并附加 recovery 块。
    pub summary_validate_paths: bool,
    /// true：dynamic 上下文进首条 `[Context]` user；false：与 static 合并进 system（旧行为）。
    pub envelope_dynamic_as_first_user: bool,
    /// true：Loop 送模型前以 events 对齐 tool prune（`SurfaceProjector`）；默认 false。
    pub projector_authoritative: bool,
    /// true：LLM 判定严重歧义时以澄清问题结束 Run（不进入工具循环）；Plan 模式仍跳过。
    pub query_refine_clarify: bool,
    /// 客户端未指定 `tool_surface` 时的默认工具面（`code` / `chat` / `creative`）。
    pub default_tool_surface: String,
    /// Static system profile catalog overlay（空 = 仅内置 `builtin.toml`）。
    pub prompt_profiles_path: String,
    /// Chat / Creative 面的上下文与 MCP 策略。
    #[serde(default)]
    pub chat_surface: ChatSurfaceSection,
    /// 意图路由：general/off_repo → Chat 面；工程任务 → Code 面。
    #[serde(default)]
    pub intent_routing: IntentRoutingSection,
    /// Vision 附件预算；见 [`MediaSection`]。
    #[serde(default)]
    pub media: MediaSection,
    /// 上下文三闸（推 / 拉 / 清）的启停与落位；见 [`GatesSection`]。
    ///
    /// ⚠️ 本段挂在 `[context]` 之下，而 `[context]` **不参与热重载**
    /// （热重载只在 ModelRouter / MCP / `[permissions]` 的 SwappableGovernance 范围内），
    /// 改完必须重启 daemon 才生效。
    #[serde(default)]
    pub gates: GatesSection,
}

/// `[context.gates]`：上下文闸的启停。
///
/// 闸的判据（决定一份状态该走哪条通道）：
///
/// | 状态特征 | 通道 | 形态 |
/// |---|---|---|
/// | 不知道它下一步就会做错 | **推** | 进上下文，每轮都给 |
/// | 只是可能用得上 | **拉** | 暴露成工具，模型自己取 |
/// | 已经用完了 | **清** | 移出上下文，保留可恢复入口 |
///
/// 三条通道互不替代：只有推会单调增长撑爆预算；只有拉会在「没想到去拉」时**静默**漏信息；
/// 推 + 拉而没有清，仍会一路累积到 context rot。
///
/// ```toml
/// [context.gates]
/// pull_cleared_result = true      # 拉：builtin:read_cleared_result
/// clear_tool_results = true       # 清：超长 tool_result 可恢复淘汰
/// clear_every_turn = true         # 清：每轮都执行（false = 仅压缩前）
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct GatesSection {
    /// 拉闸：`builtin:read_cleared_result`，按 `call_id` 取回被清闸淘汰的 tool 结果原文。
    pub pull_cleared_result: bool,
    /// 清闸：超长 `tool_result` → 可恢复淘汰（丢内容、保 `tool_use` 调用记录）。
    pub clear_tool_results: bool,
    /// 清闸执行时机：`true` = **每轮**（默认），`false` = 仅在压缩前。
    ///
    /// 每轮执行是安全的，前提是清闸保持三条性质：幂等 / 不动热区 / 原文可恢复。
    /// 若你替换了清闸实现并破坏了其中任一条，请把它关回 `false`。
    pub clear_every_turn: bool,
}

impl Default for GatesSection {
    fn default() -> Self {
        Self {
            pull_cleared_result: true,
            clear_tool_results: true,
            clear_every_turn: true,
        }
    }
}

/// `[context.intent_routing]`：用户 prompt → 有效 ToolSurface（与 ApprovalMode 正交）。
///
/// ```toml
/// [context.intent_routing]
/// enabled = true                  # false = 仅尊重客户端显式 tool_surface
/// auto_route_general = true       # general/off_repo 且无 @ 上下文时 effective=chat
/// rule_routing_enabled = true     # Tier-1 规则（算术、关键词）；零 LLM
/// rule_arithmetic = true          # 纯算术 → general
/// rule_general_off_repo = true    # 天气等 off_repo 模式
/// prompt_off_repo_guard = true    # 未 auto 到 Chat 时，Code 面追加禁止搜仓库 prompt 段
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct IntentRoutingSection {
    /// 总开关；false 时 [`laji_intent::route_intent`] 返回 passthrough。
    pub enabled: bool,
    /// general / off_repo 意图是否自动将 effective surface 降为 Chat（0 builtin）。
    pub auto_route_general: bool,
    /// 是否启用 Tier-1 规则分类。
    pub rule_routing_enabled: bool,
    /// 纯算术表达式 → [`crate::domain::intent::QueryIntent::General`]。
    pub rule_arithmetic: bool,
    /// 口语 off-repo 模式（天气、翻译等）→ OffRepo。
    pub rule_general_off_repo: bool,
    /// Code 面检测到 off-repo 但未 auto_route 时，注入 off-repo prompt 守卫。
    pub prompt_off_repo_guard: bool,
}

impl Default for IntentRoutingSection {
    fn default() -> Self {
        Self {
            enabled: true,
            auto_route_general: true,
            rule_routing_enabled: true,
            rule_arithmetic: true,
            rule_general_off_repo: true,
            prompt_off_repo_guard: true,
        }
    }
}

/// `[context.chat_surface]`：Chat 工具面的 prompt 与 MCP 策略。
///
/// ```toml
/// [context.chat_surface]
/// omit_workspace_context = true   # 无 @/打开文件时不注入 [Context] 环境块
/// omit_project_rules = true       # Chat 面不加载 `.laji/rules/`
/// omit_memory = true              # 不注入 L0 memory
/// allow_mcp = false               # 默认不带 MCP；CreateRun.mcp_servers 非空且 true 时可挂
/// companion_allow_mcp = true      # 桌宠面默认挂已装插件的 MCP（装了即用），置 false 才关
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ChatSurfaceSection {
    /// 无显式上下文触发时跳过 workspace 环境块。
    pub omit_workspace_context: bool,
    /// 不加载 L0 `.laji/rules/`。
    pub omit_project_rules: bool,
    /// 不注入 L0 memory（项目 + 全局）。
    pub omit_memory: bool,
    /// 允许 Chat Run 挂载 `CreateRun.mcp_servers` 所列 MCP（默认关，防 schema 膨胀）。
    pub allow_mcp: bool,
    /// 允许 Companion（桌宠）Run 挂载 MCP（默认**开**）。
    ///
    /// 与 [`Self::allow_mcp`] 分开的理由：Chat 面是省流开关，它要求客户端在
    /// `CreateRun.mcp_servers` 里点名；桌宠说不出宿主装了哪些插件，只能由宿主把
    /// 「这台机器上已登记的 MCP」给它，否则就是「插件装好了、宠物却以为没有手」。
    pub companion_allow_mcp: bool,
}

impl Default for ChatSurfaceSection {
    fn default() -> Self {
        Self {
            omit_workspace_context: true,
            omit_project_rules: true,
            omit_memory: true,
            allow_mcp: false,
            companion_allow_mcp: true,
        }
    }
}

/// L0 记忆注入策略：全量 / 按需 recall / 仅 pinned verified。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MemoryInjectionMode {
    /// 注入 workspace 内全部 active 条目（预算内截断）。
    Full,
    /// 默认：pinned verified + query recall top-k + capped tentative。
    #[default]
    Recall,
    /// 仅 UserConfirmed / ToolResult verified；benchmark 用。
    Minimal,
}

/// `[memory]`：Memory V2/V3 写入门控、注入与后台 extract/consolidate。
///
/// ```toml
/// [memory]
/// verified_threshold = 0.9
/// allow_inferred = false
/// auto_digest = false
/// extract_user_facts = true     # Run 终态自动抽取用户事实（默认开 = 开箱即用）
/// injection_mode = "recall"       # full | recall | minimal
/// pinned_max_entries = 20
/// recall_top_k = 8
/// recall_min_score = 0.35
/// tentative_max_entries = 5
/// extract_on_run_end = true
/// consolidate_enabled = true
/// consolidate_interval_hours = 24
/// consolidate_min_sessions = 5
/// profile_enabled = false      # 终态把用户确认过的跨项目偏好归纳进全局记忆（__global__）
/// profile_max_entries = 20     # 归纳进全局记忆的条目上限
/// induction_enabled = false    # LLM 画像归纳总开关；只发摘要行 + remember 事实，不发会话正文
/// induction_interval_hours = 24
/// induction_min_sessions = 20    # 攒够 20 个已终结会话才允许跑一次画像归纳
/// induction_daily_max_runs = 1
/// induction_auto_promote_min_confidence = 0.85
/// induction_max_input_chars = 12000
/// induction_timeout_secs = 60
/// induction_model = ""         # 空 = 取 daemon 默认轻量模型
/// extract_llm_enabled = true     # Run 终态用一次小模型抽事实（替代 20 词触发词表）
/// extract_llm_min_user_messages = 2
/// extract_llm_max_input_chars = 8000
/// extract_llm_timeout_secs = 30
/// extract_llm_max_facts = 5
/// extract_llm_min_confidence = 0.55
/// extract_llm_model = ""         # 空 = 取 daemon 默认轻量模型
/// backend = "mens0_embedded"   # 或 "legacy"（state.db 内 memory_entries）
/// ```
///
/// 写入路径只有三条：
/// 1. 用户显式：`builtin:remember` / CLI / settings —— 不经准入（用户说记就得记）；
/// 2. 自动抽取（默认开）：`extract_user_facts = true` 时在 Run 终态跑。中断的 Run
///    （末条助手文本是 `(stopped: …)` 桩）整段跳过；legacy 后端再逐条过 `admission`
///    内容门，mens0 后端用其自身 ingest（拒绝计数记在 `memory-ops` 的 `extract`）；
/// 3. 旧 `SessionDigest` 旁路：已停用（会话正文只进情景层）。
///
/// 归纳作业（`induction_*`）是第四条**与前三者独立**的路径：它不写正文，只把「会话摘要行 +
/// 用户事实」发给模型，产物先落候选队列（`state.db.memory_profile_candidates`）；只有
/// `profile_enabled = true` 时高置信的 `assistant_behavior` 候选才会自动升格到 `__global__`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryBackend {
    /// 进程内 mens0（默认）；外部 Agent 仍用独立 `mens0d`。
    Mens0Embedded,
    /// Laji 内置 `state.db` memory_entries（迁移用）。
    Legacy,
}

impl Default for MemoryBackend {
    fn default() -> Self {
        Self::Mens0Embedded
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct MemorySection {
    /// 记忆后端；`mens0_embedded` 不写 `state.db` 的 memory 表。
    pub backend: MemoryBackend,
    /// 覆盖 mens0 SQLite 路径；空 = [`mens0_db_path()`]。
    pub mens0_db_path: String,
    pub verified_threshold: f32,
    pub allow_inferred: bool,
    /// 是否允许 Run 终态把会话摘要写成 `SessionDigest` 语义条目。
    ///
    /// 默认 `false`：会话正文（末条助手原文）只进情景层，不进长期语义记忆
    /// （`docs/design/memory-architecture-review.md` §4 L1）。
    pub auto_digest: bool,
    /// Run 终态自动从对话里抽取用户事实。
    ///
    /// 默认 `true`：记忆要开箱可用，不能指望用户先去翻配置。抽取结果一律先过
    /// `admission` 内容门（运行噪声 / 纯数字 / 过短 / 半句 / 过程叙述），被拒原因落
    /// `memory-ops`（`kind = admission_reject`）；模型已调 `builtin:remember` 的 Run 整段跳过，
    /// 不重复记。关掉它 = 只保留用户显式写入与周期性归纳。
    pub extract_user_facts: bool,
    pub injection_mode: MemoryInjectionMode,
    pub pinned_max_entries: u32,
    pub recall_top_k: u32,
    pub recall_min_score: f32,
    pub tentative_max_entries: u32,
    pub extract_on_run_end: bool,
    pub consolidate_enabled: bool,
    pub consolidate_interval_hours: u32,
    pub consolidate_min_sessions: u32,
    /// 是否在 Run 终态把「用户确认过的跨项目偏好」归纳进全局记忆（`__global__`）。
    ///
    /// 默认 `false`：全局命名空间影响**所有**项目，属于需要用户显式开启的行为；
    /// 手动执行用 `laji memory profile`（与自动归纳共用同一套判定）。
    pub profile_enabled: bool,
    /// 归纳进全局记忆的条目上限（按置信度/新近度取）。
    pub profile_max_entries: u32,
    /// LLM 画像归纳总开关；默认 `false`。
    ///
    /// 开启后只发送「已终结会话的摘要行 + 用户 `remember` 的事实」，
    /// **不发送会话正文**（正文只进情景层）。
    pub induction_enabled: bool,
    /// 归纳间隔（小时）。
    pub induction_interval_hours: u32,
    /// 达到该数量的新终结会话才触发归纳。
    pub induction_min_sessions: u32,
    /// 每日封顶次数。
    pub induction_daily_max_runs: u32,
    /// 自动升格到全局记忆的置信门槛（仅「关于助手行为」类）。
    pub induction_auto_promote_min_confidence: f32,
    /// 单次归纳喂给模型的材料字符上限。
    pub induction_max_input_chars: usize,
    /// 单次模型调用超时（秒）。
    pub induction_timeout_secs: u64,
    /// 归纳用的模型；空 = 取 daemon 默认轻量模型。
    pub induction_model: String,
    /// Run 终态用**一次小模型调用**抽用户事实，替掉 20 个触发词的规则表。
    ///
    /// 默认 `true`：规则式抽取在真实对话里几乎不命中（生产库 1519 次抽取产出 0 条），
    /// 开着它才有「记忆」可言。关掉 = 退回 `laji_memory::extract_candidates` 的触发词表。
    /// 失败一律静默（超时 / 非法 JSON / 网络错只落 `memory-ops`），不影响 Run 终态。
    pub extract_llm_enabled: bool,
    /// 至少这么多条用户消息才值得叫一次模型（短对话没有可记的东西，也省钱）。
    pub extract_llm_min_user_messages: u32,
    /// 单次喂给模型的对话字符上限（保尾部：结论在后半段）。
    pub extract_llm_max_input_chars: usize,
    /// 单次模型调用超时（秒）。
    pub extract_llm_timeout_secs: u64,
    /// 单次最多采纳几条事实。
    pub extract_llm_max_facts: u32,
    /// 采纳置信度下限。
    pub extract_llm_min_confidence: f32,
    /// 抽取用的模型；空 = 取 daemon 默认轻量模型。
    pub extract_llm_model: String,
    /// 语义重排后端：OpenAI 兼容 `POST <url>`（`.../v1/embeddings`）；空 = 关闭。
    ///
    /// 关闭时召回是纯词法（CJK bigram + 稀疏哈希向量），同义改述召不回来。
    /// 开启后由 mens0 做「词法宽召回 → 真向量重排」，gateway 挂掉自动保留词法结果。
    pub recall_embedding_url: String,
    /// 空 = `text-embedding-3-small`。
    pub recall_embedding_model: String,
    /// Bearer token；本地 Ollama / vLLM 留空。
    pub recall_embedding_api_key: String,
    /// 送进重排的词法候选池大小（需 ≥ `recall_top_k`）。
    pub recall_embedding_pool: u32,
    /// 信念裁决方式：`rules`（规则词表，默认）/ `http`（LLM 网关，失败回退规则）。
    ///
    /// 规则裁决只认固定矛盾词对（`wsl`/`windows`、`pnpm`/`npm` …）与否定词，
    /// 真实语义冲突会漏判成「各自成立」并存；`http` 教 mens0 把新事实与候选一起
    /// POST 给网关判 ADD/SUPERSEDE/DEFER。默认 `rules` 保持既有行为。
    pub belief_mode: String,
    /// `belief_mode = http` 时的裁决网关：POST `{ new, candidates }`。
    pub belief_arbitrate_url: String,
    /// 实体图多跳召回跳数（0 = 关闭；默认 2，与 mens0 默认一致）。
    pub graph_recall_hops: u32,
    /// 会话抽取方式：`rules`（默认）/ `http` / `both`。
    pub extract_mode: String,
    /// `extract_mode` 含 http 时的抽取网关：POST `{ turns }` → `{ facts }`。
    pub extract_http_url: String,
}

impl Default for MemorySection {
    fn default() -> Self {
        Self {
            backend: MemoryBackend::default(),
            mens0_db_path: String::new(),
            verified_threshold: 0.9,
            allow_inferred: false,
            auto_digest: false,
            extract_user_facts: true,
            injection_mode: MemoryInjectionMode::Recall,
            pinned_max_entries: 20,
            recall_top_k: 8,
            recall_min_score: 0.35,
            tentative_max_entries: 5,
            extract_on_run_end: true,
            consolidate_enabled: true,
            consolidate_interval_hours: 24,
            consolidate_min_sessions: 5,
            profile_enabled: false,
            profile_max_entries: 20,
            induction_enabled: false,
            induction_interval_hours: 24,
            induction_min_sessions: 20,
            induction_daily_max_runs: 1,
            induction_auto_promote_min_confidence: 0.85,
            induction_max_input_chars: 12_000,
            induction_timeout_secs: 60,
            induction_model: String::new(),
            extract_llm_enabled: true,
            extract_llm_min_user_messages: 2,
            extract_llm_max_input_chars: 8_000,
            extract_llm_timeout_secs: 30,
            extract_llm_max_facts: 5,
            extract_llm_min_confidence: 0.55,
            extract_llm_model: String::new(),
            recall_embedding_url: String::new(),
            recall_embedding_model: String::new(),
            recall_embedding_api_key: String::new(),
            recall_embedding_pool: 32,
            belief_mode: "rules".into(),
            belief_arbitrate_url: String::new(),
            graph_recall_hops: 2,
            extract_mode: "rules".into(),
            extract_http_url: String::new(),
        }
    }
}

impl Default for ContextSection {
    fn default() -> Self {
        Self {
            injection_mode: ContextInjectionMode::Lazy,
            pre_turn_snip: true,
            skip_unchanged_dynamic: true,
            slim_tool_schema: true,
            prompt_phase_split: true,
            text_only_after_terminal_tool: true,
            compact_send_tool_schemas: false,
            pre_query_maintenance: true,
            pre_query_tool_compress: PreQueryToolCompress::Pressure,
            pre_query_compact_history_tokens: 0,
            total_tokens: 12_000,
            rules_tokens: 2_000,
            memory_tokens: 1_000,
            session_memory_tokens: 1_500,
            session_memory_max_sessions: 8,
            session_memory_auto_remember: true,
            repo_map_tokens: 0,
            attachments_tokens: 10_000,
            attachment_file_tokens: 3_000,
            open_files_tokens: 300,
            selection_tokens: 4_000,
            diagnostics_tokens: 1_000,
            terminal_tokens: 500,
            snippets_tokens: 0,
            snippet_count: 0,
            history_summary_tokens: 2_000,
            snapshot_entries: 0,
            git_status_lines: 0,
            compact_at_tokens: 0,
            compact_at_messages: 0,
            compact_keep_recent_turns: 6,
            read_min_limit: 80,
            read_max_chars_per_path: 200_000,
            read_page_max_chars: 24_000,
            side_spill_threshold_bytes: 0,
            side_spill_preview_bytes: 0,
            side_inline_max_bytes: 0,
            confirm_before_edit: false,
            compact_tool_output_chars: 800,
            compact_pressure_ratio: 0.80,
            prune_before_compact: true,
            prune_tool_result_chars: 0,
            collapse_stale_reads: true,
            compact_overflow_aggressive: true,
            caveman_enabled: false,
            personalized_repo_map: true,
            async_compact_enabled: false,
            extractive_tool_output_enabled: true,
            extractive_tool_output_trigger_chars: 0,
            compact_on_milestone: false,
            summary_validate_paths: true,
            envelope_dynamic_as_first_user: true,
            projector_authoritative: false,
            query_refine_clarify: true,
            default_tool_surface: "code".into(),
            prompt_profiles_path: String::new(),
            chat_surface: ChatSurfaceSection::default(),
            intent_routing: IntentRoutingSection::default(),
            media: MediaSection::default(),
            gates: GatesSection::default(),
        }
    }
}

/// `[index]`：代码索引配置 —— **已废弃，不再生效**。
///
/// 代码检索已去索引化（见 `docs/代码检索去索引化-设计与迁移.md`）：仓库检索统一由
/// `builtin:grep`（ripgrep 子进程）承担，daemon 不再打开 `index.db`、
/// 不再注册 `codebase_search` / `find_symbol`、不再生成 repo map 或做索引预检索。
///
/// 本节仅为**向后兼容**保留：既有 `config.toml` 里的 `[index]` 段不会导致启动失败，
/// 但其中任何字段都不再被读取。可以安全删除。
///
/// ```toml
/// [index]
/// enabled = true                     # 忽略（索引已下线）
/// max_files = 20000                  # 单 workspace 最多索引的文件数；超出部分不索引并在 index status 标记 truncated
/// max_file_kib = 1024                # 超过此大小（KiB）的文件跳过
/// window_lines = 60                  # 无 grammar 语言 / 超长块的窗口行数
/// window_overlap = 10                # 相邻窗口重叠行数
/// max_chunk_lines = 150              # 单块最大行数；超过拆子定义或切窗口
/// embeddings = false                 # true = 为每块生成向量并做混合检索（需 API key，产生费用）
/// embedding_model = "text-embedding-3-small"
/// embedding_base_url = ""            # 空 = provider 为 openai_compatible 时沿用 [model].base_url，否则 OpenAI 官方地址
/// embedding_batch = 64               # 每次 /embeddings 请求的块数
/// watch = true                       # 文件变更 debounce 后自动增量索引
/// embedding_backend = "auto"         # auto | openai_compatible | ollama | off
/// ollama_base_url = "http://127.0.0.1:11434"
/// ollama_embedding_model = "nomic-embed-text"
/// lsp_warm_max_symbols = 200          # 索引完成后预热 LSP references；0 = 关
/// lsp_batch = true                   # IDE 桥不可用时 spawn batch language server
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct IndexSection {
    pub enabled: bool,
    pub max_files: u32,
    pub max_file_kib: u32,
    pub window_lines: u32,
    pub window_overlap: u32,
    pub max_chunk_lines: u32,
    pub embeddings: bool,
    pub embedding_model: String,
    pub embedding_base_url: String,
    pub embedding_batch: u32,
    pub watch: bool,
    /// `auto`：优先探测本地 Ollama，否则 OpenAI 兼容（需 API key）；`off` 强制词法检索。
    pub embedding_backend: String,
    pub ollama_base_url: String,
    pub ollama_embedding_model: String,
    /// 索引完成后预热 LSP references 缓存的符号上限；0 = 不预热。
    pub lsp_warm_max_symbols: u32,
    /// IDE 桥不可用时 spawn rust-analyzer / typescript-language-server 批量预热。
    pub lsp_batch: bool,
}

impl Default for IndexSection {
    fn default() -> Self {
        Self {
            enabled: true,
            max_files: 20_000,
            max_file_kib: 1024,
            window_lines: 60,
            window_overlap: 10,
            max_chunk_lines: 150,
            embeddings: true,
            embedding_model: "text-embedding-3-small".into(),
            embedding_base_url: String::new(),
            embedding_batch: 64,
            watch: true,
            embedding_backend: "auto".into(),
            ollama_base_url: "http://127.0.0.1:11434".into(),
            ollama_embedding_model: "nomic-embed-text".into(),
            lsp_warm_max_symbols: 200,
            lsp_batch: true,
        }
    }
}

impl IndexSection {
    /// 结构性校验：窗口参数必须能推进，否则索引死循环。
    pub fn validate(&self) -> AgentResult<()> {
        if self.window_lines == 0 {
            return Err(AgentError::Other("[index].window_lines must be > 0".into()));
        }
        if self.window_overlap >= self.window_lines {
            return Err(AgentError::Other(
                "[index].window_overlap must be smaller than window_lines".into(),
            ));
        }
        if self.max_chunk_lines == 0 {
            return Err(AgentError::Other(
                "[index].max_chunk_lines must be > 0".into(),
            ));
        }
        if self.embeddings {
            let b = self.embedding_backend.trim().to_lowercase();
            if (b == "openai_compatible" || b == "openai") && self.embedding_model.trim().is_empty()
            {
                return Err(AgentError::Other(
                    "[index].embedding_model is required when embedding_backend = openai_compatible"
                        .into(),
                ));
            }
            if b == "ollama" && self.ollama_embedding_model.trim().is_empty() {
                return Err(AgentError::Other(
                    "[index].ollama_embedding_model is required when embedding_backend = ollama"
                        .into(),
                ));
            }
        }
        Ok(())
    }

    /// 是否启用向量（`embeddings` 且 backend 非 off）。
    pub fn embeddings_enabled(&self) -> bool {
        if !self.embeddings {
            return false;
        }
        !matches!(
            self.embedding_backend.trim().to_lowercase().as_str(),
            "off" | "false" | "none"
        )
    }
}

/// `[rag]`：Retrieval Plane（`laji-rag`）backend 开关与预检索超时。
///
/// ```toml
/// [rag]
/// enabled = true
/// backends = ["code", "memory"]       # code | memory | web | doc
/// pre_retrieval_timeout_secs = 3      # 预检索墙钟上限；超时则跳过 snippets
/// web_pre_retrieval = false           # true 且 intent=off_repo 时启用 web backend
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RagSection {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_rag_backends")]
    pub backends: Vec<String>,
    #[serde(default = "default_pre_retrieval_timeout_secs")]
    pub pre_retrieval_timeout_secs: u64,
    #[serde(default)]
    pub web_pre_retrieval: bool,
}

fn default_rag_backends() -> Vec<String> {
    vec!["code".into(), "memory".into()]
}

fn default_pre_retrieval_timeout_secs() -> u64 {
    3
}

impl Default for RagSection {
    fn default() -> Self {
        Self {
            enabled: true,
            backends: default_rag_backends(),
            pre_retrieval_timeout_secs: default_pre_retrieval_timeout_secs(),
            web_pre_retrieval: false,
        }
    }
}

impl RagSection {
    pub fn backend_enabled(&self, id: &str) -> bool {
        if !self.enabled {
            return false;
        }
        self.backends
            .iter()
            .any(|b| b.trim().eq_ignore_ascii_case(id))
    }

    pub fn validate(&self) -> AgentResult<()> {
        if self.pre_retrieval_timeout_secs == 0 {
            return Err(AgentError::Other(
                "[rag].pre_retrieval_timeout_secs must be > 0".into(),
            ));
        }
        Ok(())
    }
}

/// MCP（Model Context Protocol）server 列表；daemon 启动时逐个连接（stdio 子进程或 Streamable HTTP）。
///
/// ```toml
/// [[mcp.servers]]
/// name = "github"                    # 工具名前缀：mcp:github:<tool>
/// transport = "stdio"                # stdio（默认）| http
/// command = "npx"                    # stdio：可执行文件
/// args = ["-y", "@modelcontextprotocol/server-github"]
/// env = { GITHUB_TOKEN = "${GITHUB_TOKEN}" }
/// kind = "execute"                   # execute | write | read_only
/// trust_annotations = false
/// timeout_ms = 60000                 # 单次 tools/call 上限；0 = 默认 60000
/// reconnect_max_attempts = 0         # 断连后自动重连次数；0 = 不自动重连（默认）
/// reconnect_backoff_ms = 1000        # 重连退避基数；0 = 默认 1000
///
/// [[mcp.servers]]
/// name = "remote"
/// transport = "http"
/// url = "https://mcp.example.com/mcp"          # http：端点 URL
/// headers = { X-Org = "${MCP_ORG}" }           # http：附加请求头，值支持 ${VAR}
/// auth = { type = "bearer", token_env = "MCP_TOKEN" }   # Authorization: Bearer ${MCP_TOKEN}
/// ```
///
/// 某个 server 启动失败只记 warn 并跳过，不阻塞 daemon：外部进程可用性不应决定
/// 本地 Agent 能否工作。名称非法 / 重复、transport 与必填字段不匹配属于配置错误，启动失败。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct McpSection {
    #[serde(default)]
    pub servers: Vec<McpServerConfig>,
}

/// MCP 传输类型（`[[mcp.servers]].transport`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum McpTransportKind {
    /// 子进程 stdin/stdout，换行分帧 JSON-RPC。
    #[default]
    Stdio,
    /// MCP 2025-03-26 Streamable HTTP：POST JSON-RPC，响应 JSON 或 SSE；可选 GET 长连接接收通知。
    Http,
}

impl McpTransportKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Stdio => "stdio",
            Self::Http => "http",
        }
    }
}

/// `[[mcp.servers]].auth`。
///
/// ```toml
/// auth = { type = "bearer", token_env = "GITHUB_TOKEN" }   # Authorization: Bearer ${GITHUB_TOKEN}
/// auth = { type = "oauth" }                                # MCP OAuth 2.1 + PKCE（401 时浏览器登录）
/// auth = { type = "oauth", client_id = "…", scopes = ["a", "b"] }
/// ```
///
/// HTTP transport 未配置 `auth` 时，收到 401 也会自动尝试 OAuth 发现与授权。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct McpAuthConfig {
    /// `bearer` | `oauth`（空字符串同 oauth）。
    #[serde(rename = "type", default)]
    pub kind: String,
    /// bearer：读取 token 的环境变量名（不把 token 写进配置）。
    #[serde(default)]
    pub token_env: String,
    /// oauth：预注册 client_id；未设置且 AS 支持 RFC7591 时动态注册。
    #[serde(default)]
    pub client_id: String,
    /// oauth：可选 token endpoint 覆盖（一般靠 AS metadata 发现）。
    #[serde(default)]
    pub token_url: String,
    /// oauth：请求 scope；未设置时用 401 `WWW-Authenticate` 或 PRM `scopes_supported`。
    #[serde(default)]
    pub scopes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpServerConfig {
    /// 工具名前缀 `mcp:<name>:<tool>`；限 `[A-Za-z0-9_-]`，须唯一。
    pub name: String,
    /// `stdio`（默认）| `http`。
    #[serde(default = "default_mcp_transport")]
    pub transport: String,
    /// stdio：可执行文件，按 daemon 的 `PATH` 查找；http 时忽略。
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    /// 追加到子进程环境；值中的 `${VAR}` 用 daemon 环境变量展开，未定义时保留原文。
    /// 注意：secret 应通过 daemon 环境注入而不是写进本文件。
    #[serde(default)]
    pub env: std::collections::BTreeMap<String, String>,
    /// http：MCP 端点 URL（如 `https://host/mcp`）；stdio 时忽略。
    #[serde(default)]
    pub url: String,
    /// http：附加请求头；值支持 `${VAR}` 展开。
    #[serde(default)]
    pub headers: std::collections::BTreeMap<String, String>,
    /// http：鉴权；`None` = 不加 Authorization 头。
    #[serde(default)]
    pub auth: Option<McpAuthConfig>,
    /// 断连后自动重连的最大尝试次数；0 = 不自动重连（等待用户在连接器页点「重连」）。默认 0。
    #[serde(default = "default_reconnect_attempts")]
    pub reconnect_max_attempts: u32,
    /// 重连退避基数（毫秒），第 n 次等待 `base × 2^(n-1)`，封顶 60 s；0 = 使用默认 1000。
    #[serde(default)]
    pub reconnect_backoff_ms: u64,
    /// `execute`（默认）| `write` | `read_only`。MCP 工具的副作用无法静态判断，
    /// 默认按最严格类别处理；只有明确知道 server 只读时才降级。
    #[serde(default = "default_mcp_kind")]
    pub kind: String,
    /// 是否信任 server 在 `tools/list` 里声明的 `annotations.readOnlyHint`。
    /// 默认 false：注解由 server 自报，恶意或有 bug 的 server 可借此绕过审批。
    #[serde(default)]
    pub trust_annotations: bool,
    /// 单次 `tools/call` 超时（毫秒）；0 = 使用默认 60000。
    #[serde(default)]
    pub timeout_ms: u64,
    /// 禁用的远端工具名（MCP `tools/list` 里的 name，不含 `mcp:<server>:` 前缀）。
    #[serde(default)]
    pub disabled_tools: Vec<String>,
}

fn default_mcp_kind() -> String {
    "execute".into()
}

fn default_mcp_transport() -> String {
    "stdio".into()
}

/// `reconnect_max_attempts` 默认值。
pub const DEFAULT_MCP_RECONNECT_ATTEMPTS: u32 = 0;
/// `reconnect_backoff_ms = 0` 时的基数。
pub const DEFAULT_MCP_RECONNECT_BACKOFF_MS: u64 = 1000;

fn default_reconnect_attempts() -> u32 {
    DEFAULT_MCP_RECONNECT_ATTEMPTS
}

impl McpServerConfig {
    /// 解析 `transport`；非法值是配置错误。
    pub fn transport_kind(&self) -> AgentResult<McpTransportKind> {
        match self.transport.trim().to_ascii_lowercase().as_str() {
            "" | "stdio" => Ok(McpTransportKind::Stdio),
            "http" | "streamable_http" | "streamable-http" => Ok(McpTransportKind::Http),
            other => Err(AgentError::Other(format!(
                "[[mcp.servers]] {}: transport must be stdio|http, got {other:?}",
                self.name
            ))),
        }
    }

    pub fn reconnect_backoff(&self) -> std::time::Duration {
        std::time::Duration::from_millis(if self.reconnect_backoff_ms == 0 {
            DEFAULT_MCP_RECONNECT_BACKOFF_MS
        } else {
            self.reconnect_backoff_ms
        })
    }

    /// 解析 `kind`；非法值是配置错误。
    pub fn tool_kind(&self) -> AgentResult<crate::ports::tool::ToolKind> {
        use crate::ports::tool::ToolKind;
        match self.kind.as_str() {
            "execute" => Ok(ToolKind::Execute),
            "write" => Ok(ToolKind::Write),
            "read_only" | "readonly" => Ok(ToolKind::ReadOnly),
            other => Err(AgentError::Other(format!(
                "[[mcp.servers]] {}: kind must be execute|write|read_only, got {other:?}",
                self.name
            ))),
        }
    }

    pub fn timeout(&self) -> std::time::Duration {
        std::time::Duration::from_millis(if self.timeout_ms == 0 {
            60_000
        } else {
            self.timeout_ms
        })
    }
}

impl McpSection {
    /// 严格校验：名称合法且唯一、每条 server 配置合法；任一失败即 `Err`。
    /// daemon 启动 / 热加载用 [`McpSection::partition_valid`]，单条坏配置不得拖垮引擎。
    pub fn validate(&self) -> AgentResult<()> {
        let mut seen = std::collections::HashSet::new();
        for s in &self.servers {
            s.validate()?;
            if !seen.insert(s.name.as_str()) {
                return Err(AgentError::Other(format!(
                    "[[mcp.servers]] duplicate name {:?}",
                    s.name
                )));
            }
        }
        Ok(())
    }

    /// 逐条校验：返回 `(合法条目, [(name, 错误)])`。重名时保留第一条，后续视为非法。
    pub fn partition_valid(&self) -> (Vec<McpServerConfig>, Vec<(String, String)>) {
        let mut seen = std::collections::HashSet::new();
        let mut valid = Vec::new();
        let mut invalid = Vec::new();
        for s in &self.servers {
            if let Err(e) = s.validate() {
                invalid.push((s.name.clone(), e.to_string()));
                continue;
            }
            if !seen.insert(s.name.clone()) {
                invalid.push((
                    s.name.clone(),
                    format!("[[mcp.servers]] duplicate name {:?}", s.name),
                ));
                continue;
            }
            valid.push(s.clone());
        }
        (valid, invalid)
    }
}

impl McpServerConfig {
    /// 单条 server 校验：名称字符集、transport 必填项、HTTP URL 校验链、auth、kind。
    pub fn validate(&self) -> AgentResult<()> {
        let s = self;
        {
            if s.name.is_empty()
                || !s
                    .name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            {
                return Err(AgentError::Other(format!(
                    "[[mcp.servers]] name {:?} must match [A-Za-z0-9_-]+",
                    s.name
                )));
            }
            match s.transport_kind()? {
                McpTransportKind::Stdio => {
                    if s.command.trim().is_empty() {
                        return Err(AgentError::Other(format!(
                            "[[mcp.servers]] {}: command is required for transport = stdio",
                            s.name
                        )));
                    }
                }
                McpTransportKind::Http => {
                    let url = s.url.trim();
                    if !(url.starts_with("http://") || url.starts_with("https://")) {
                        return Err(AgentError::Other(format!(
                            "[[mcp.servers]] {}: url must start with http:// or https:// for transport = http",
                            s.name
                        )));
                    }
                    crate::mcp_http_url::validate_mcp_http_url(url).map_err(|e| {
                        AgentError::Other(format!("[[mcp.servers]] {}: {}", s.name, e))
                    })?;
                }
            }
            if let Some(auth) = &s.auth {
                match auth.kind.as_str() {
                    "bearer" => {
                        if auth.token_env.trim().is_empty() {
                            return Err(AgentError::Other(format!(
                                "[[mcp.servers]] {}: auth.token_env is required for type = bearer",
                                s.name
                            )));
                        }
                    }
                    "oauth" | "" => {}
                    other => {
                        return Err(AgentError::Other(format!(
                            "[[mcp.servers]] {}: auth.type must be bearer|oauth, got {other:?}",
                            s.name
                        )))
                    }
                }
            }
            s.tool_kind()?;
        }
        Ok(())
    }
}

/// `[model]`：模型网关。两种写法可并存：
///
/// ```toml
/// [model]                                # 旧写法：单模型；自动映射为名为 "default" 的 profile
/// provider = "openai_compatible"         # openai_compatible | openai | anthropic
/// model_id = "gpt-4o-mini"
/// base_url = ""                          # 空 = 官方地址
/// reasoning_budget_tokens = 0            # Anthropic extended thinking 预算（token）；0 = 关闭；仅 supports_reasoning 的 profile 生效
///
/// [[model.profiles]]                     # 多模型：每段一个 profile；name 唯一，限 [A-Za-z0-9_-]
/// name = "main"
/// provider = "anthropic"
/// model_id = "claude-sonnet-4-5"
/// base_url = ""
/// api_key_env = "ANTHROPIC_API_KEY"      # 空 = LAJI_API_KEY → 厂商默认变量
/// api_key_required = true                # false = 无 key 也发请求（Ollama / vLLM）
/// max_context_tokens = 200000            # 0 = 未知（仅诊断）
/// supports_tools = true                  # false = 不发送 tools（纯文本模型）
/// supports_reasoning = true              # 配合 [model].reasoning_budget_tokens
/// input_price_per_m = 3.0                # USD / 1M token；缺省查内置价格表；三者任一给出即整组覆盖
/// output_price_per_m = 15.0
/// cache_read_price_per_m = 0.3
/// temperature = 0.0                      # 缺省 = 不发送
///
/// [model.profiles.adapter]               # 可选；profile 级适配层（见 [model].adapter）
/// preset = "ollama_openai"               # standard | ollama_openai
/// promote_content_tool_calls = true      # 可选；覆盖 preset
/// max_output_tokens_cap = 2048           # 可选；覆盖 preset；0 = 跟随 preset
///
/// [model.profiles.extra_headers]         # 可选；逐条附加到该 profile 的每个 HTTP 请求
/// "x-opencode-session" = "laji-main"     # 如 OpenCode Go 网关强制要求的 session header
///
/// [model.adapter]                        # 旧 [model] 单配置时的适配层（映射到 default profile）
/// preset = "ollama_openai"
///
/// [model.routing]
/// default = "main"                       # 请求未指定模型时使用的 profile；空 = 第一个 profile
/// fallbacks = ["cheap"]                  # 主 profile 连续失败后依次切换；空 = 不回退
/// subagent = "cheap"                     # 子 agent 默认 profile；空 = 沿用父 Run
/// [model.routing.by_subagent_kind]       # 按 kind 覆盖；空键回退 subagent，再回退父 Run
/// explore = "cheap"                      # kind=explore（只读调研）优先用轻量模型
/// general = "main"                       # kind=general（可写）可用更强模型；空 = subagent
/// summarize = "cheap"                    # 对话压缩摘要使用的 profile；空 = 沿用当前 Run 模型
/// query_refine = "cheap"                 # 用户问题归纳/清洗（检索 query）；空 = 仅规则层
/// retry_on = ["429", "5xx", "timeout"]   # 视为可重试（触发 HTTP 重试与回退）的失败类别
/// fallback_after_failures = 1            # 连续多少次可重试失败（每次已含 HTTP 层重试）后切换；0 = 不回退
///
/// [model.routing.by_approval_mode]       # 客户端 profile = "auto" 时按审批模式选 profile（G-03）
/// ask = "main"                           # Ask 模式；空 = routing.default
/// auto = "main"                          # Auto 模式（审批自动放行）
/// read_only = "cheap"                    # ReadOnly / 只读工具集
/// plan = "medium"                        # Plan 模式（先出计划）
///
/// [model.routing.by_stage]             # Run 内 explore → execute 阶段路由（PRD §3.4 简化）
/// explore = "cheap"                    # 首次写/执行工具成功前；空 = 沿用 CreateRun 解析结果
/// execute = "main"                     # 之后；空 = 沿用 explore 阶段末的模型
///
/// [model.cache]
/// enabled = false                        # 响应缓存：仅 无工具 且 temperature = 0 的请求
/// ttl_s = 3600                           # 缓存有效期（秒）；0 = 使用默认 3600
/// ```
///
/// 优先级：请求 `ModelSpec.profile` > 请求 `provider/model_id` 直连 > `routing.default` > 第一个 profile
/// > 旧 `[model]` 单配置。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ModelSection {
    pub provider: String,
    pub model_id: String,
    pub base_url: String,
    /// Anthropic thinking 预算（token）；0 = 不开启。
    pub reasoning_budget_tokens: u32,
    /// 旧 `[model]` 单配置映射为 `default` profile 时使用的适配层。
    #[serde(default)]
    pub adapter: ModelAdapterSection,
    /// `provider = "cursor"` 时的 Cloud Agents API 选项（API key、no-repo、mode 等）。
    #[serde(default = "default_model_cursor_section")]
    pub cursor: CursorCloudSection,
    pub profiles: Vec<ModelProfile>,
    pub routing: RoutingSection,
    pub cache: ModelCacheSection,
    /// 非 Vision 模型遇到 Image parts 时的降级策略。
    #[serde(default)]
    pub vision_fallback: VisionFallbackSection,
}

impl Default for ModelSection {
    fn default() -> Self {
        Self {
            provider: "openai_compatible".into(),
            model_id: "qwen/qwen3.6-27b".into(),
            base_url: "https://api.groq.com/openai/v1".into(),
            reasoning_budget_tokens: 0,
            adapter: ModelAdapterSection::default(),
            cursor: default_model_cursor_section(),
            profiles: Vec::new(),
            routing: RoutingSection::default(),
            cache: ModelCacheSection::default(),
            vision_fallback: VisionFallbackSection::default(),
        }
    }
}

/// 旧 `[model]` 单配置映射出的 profile 名。
pub const LEGACY_PROFILE_NAME: &str = "default";

/// `[model].adapter` / `[[model.profiles]].adapter`：HTTP 适配层声明；解析为 [`ModelAdapterCaps`](crate::ports::model::ModelAdapterCaps) 后写入 [`ModelConfig`](crate::ports::model::ModelConfig)。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(default)]
pub struct ModelAdapterSection {
    /// 预设：`standard`（默认）| `ollama_openai`（正文 JSON tool call + 输出 token 上限）。
    pub preset: String,
    /// 显式覆盖 preset 的 promote 行为；缺省 = 跟随 preset / 解析规则。
    pub promote_content_tool_calls: Option<bool>,
    /// 显式覆盖 preset 的 `max_tokens` cap；0 = 跟随 preset。
    pub max_output_tokens_cap: u32,
}

/// `[[model.profiles]]` 一段；字段注释见 [`ModelSection`]。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ModelProfile {
    pub name: String,
    pub provider: String,
    pub model_id: String,
    #[serde(default)]
    pub base_url: String,
    /// 非空时优先于 `api_key_env`（仅本机 dev；勿提交含 key 的 config.toml）。
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub api_key_env: String,
    #[serde(default = "default_true")]
    pub api_key_required: bool,
    #[serde(default)]
    pub max_context_tokens: u32,
    #[serde(default = "default_true")]
    pub supports_tools: bool,
    #[serde(default)]
    pub supports_reasoning: bool,
    /// true = 模型 API 支持 Vision 多模态；false 时走 `[model.vision_fallback]`。
    #[serde(default)]
    pub supports_vision: bool,
    /// 单次请求最多几张图；0 = 使用 `[context.media].max_images`。
    #[serde(default)]
    pub max_images_per_request: u32,
    /// USD / 1M input token；`None` = 查内置价格表。
    #[serde(default)]
    pub input_price_per_m: Option<f64>,
    #[serde(default)]
    pub output_price_per_m: Option<f64>,
    #[serde(default)]
    pub cache_read_price_per_m: Option<f64>,
    #[serde(default)]
    pub temperature: Option<f32>,
    #[serde(default)]
    pub adapter: ModelAdapterSection,
    /// 逐条附加到该 profile 每个 HTTP 请求的 header（`Header-Name = "value"` 子表）。
    /// 用于网关强制要求的自定义 header，如 OpenCode Go 的 `x-opencode-session`。
    #[serde(default)]
    pub extra_headers: BTreeMap<String, String>,
}

fn default_true() -> bool {
    true
}

/// `[model.routing.by_stage]`：Run 内阶段式混合模型（PRD §3.4 简化版 P1）。
/// explore = 首次写/执行类工具成功前；execute = 之后。空 = 沿用当前 Run 模型。
/// 仅切换 `[[model.profiles]]`；Auto 模式工具集全程开放，不在此锁 write/execute。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(default)]
pub struct ByStageRouting {
    pub explore: String,
    pub execute: String,
}

/// `[model.routing.by_subagent_kind]`：子 agent 按任务类别选 profile。
/// 优先级：`by_subagent_kind.{kind}` → `[model.routing].subagent` → 父 Run 当前模型。
/// explore 通常配轻量 profile（如 cheap）；general 可配 main 或留空走 subagent。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(default)]
pub struct BySubagentKindRouting {
    pub explore: String,
    pub general: String,
}

/// `[model.routing.by_approval_mode]`：客户端 `ModelSpec.profile = "auto"` 时按 Run 审批模式选 profile。
/// 某键为空 → 回退 `[model.routing].default`。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(default)]
pub struct ByApprovalModeRouting {
    /// `ApprovalMode::Ask`（写/执行需审批）。
    pub ask: String,
    /// `ApprovalMode::Auto`（除硬 deny 外自动放行）。
    pub auto: String,
    /// `ApprovalMode::ReadOnly`（只读工具集）。
    pub read_only: String,
    /// `ApprovalMode::Plan`（先计划后执行）。
    pub plan: String,
    /// `ApprovalMode::Debug`（证据链调试）。
    pub debug: String,
}

/// `[model.routing] mode`：智能路由开关。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RouteMode {
    /// 仅静态查表（`by_approval_mode` / `by_stage` / `by_subagent_kind`），不参与打分。
    #[default]
    Off,
    /// 按 `tier` 在候选 profile 中打分路由。
    Rules,
}

/// `[model.routing] tier`：规则路由档位（对齐 Cursor / Copilot 的三档语义）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RouteTier {
    /// 能力达标即可，优先便宜。
    Cost,
    /// 成本与能力的平衡点（默认）。
    #[default]
    Balance,
    /// 能力优先，成本次之。
    Intelligence,
}

/// `[model.routing]`；字段注释见 [`ModelSection`]。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct RoutingSection {
    pub default: String,
    pub fallbacks: Vec<String>,
    pub subagent: String,
    pub summarize: String,
    /// 用户问题归纳/清洗 LLM profile；空 = 仅规则层（零 API 成本）。
    pub query_refine: String,
    pub retry_on: Vec<String>,
    pub fallback_after_failures: u32,
    /// 规则路由开关：`off`（默认，仅静态查表）| `rules`（按 `tier` 打分）。
    pub mode: String,
    /// `mode = "rules"` 时的档位：`cost` | `balance` | `intelligence`。
    pub tier: String,
    /// 多轮粘性：上一轮模型仍在候选内且未落后 `switch_margin` 时保持，避免每轮抖动。
    #[serde(default = "default_true")]
    pub sticky: bool,
    /// 切换门槛（0-100）：新模型打分领先当前模型这么多才切换。
    pub switch_margin: f64,
    /// 参与规则路由的 profile 白名单；空 = 全部 profile 参与。
    pub candidates: Vec<String>,
    /// 单次输入超过该 token 数时强制偏向长上下文/强模型；0 = 不启用该信号。
    pub escalate_input_tokens: u32,
    pub by_approval_mode: ByApprovalModeRouting,
    pub by_stage: ByStageRouting,
    pub by_subagent_kind: BySubagentKindRouting,
}

impl Default for RoutingSection {
    fn default() -> Self {
        Self {
            default: String::new(),
            fallbacks: Vec::new(),
            subagent: String::new(),
            summarize: String::new(),
            query_refine: String::new(),
            retry_on: vec!["429".into(), "5xx".into(), "timeout".into()],
            fallback_after_failures: 1,
            mode: "off".into(),
            tier: "balance".into(),
            sticky: true,
            switch_margin: 8.0,
            candidates: Vec::new(),
            escalate_input_tokens: 0,
            by_approval_mode: ByApprovalModeRouting::default(),
            by_stage: ByStageRouting::default(),
            by_subagent_kind: BySubagentKindRouting::default(),
        }
    }
}

/// 可重试失败类别（`retry_on` 解析结果）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RetryClasses {
    /// HTTP 429（含 408）。
    pub rate_limit: bool,
    /// HTTP 5xx。
    pub server_error: bool,
    /// 建连 / DNS / TLS / 首字节超时。
    pub timeout: bool,
}

impl Default for RetryClasses {
    fn default() -> Self {
        Self {
            rate_limit: true,
            server_error: true,
            timeout: true,
        }
    }
}

impl RoutingSection {
    /// 解析 `mode`；未知值是配置错误。
    pub fn route_mode(&self) -> AgentResult<RouteMode> {
        match self.mode.trim().to_ascii_lowercase().as_str() {
            "" | "off" => Ok(RouteMode::Off),
            "rules" => Ok(RouteMode::Rules),
            other => Err(AgentError::Other(format!(
                "[model.routing] mode: unknown value {other:?} (expected off|rules)"
            ))),
        }
    }

    /// 解析 `tier`；未知值是配置错误。
    pub fn route_tier(&self) -> AgentResult<RouteTier> {
        match self.tier.trim().to_ascii_lowercase().as_str() {
            "" | "balance" => Ok(RouteTier::Balance),
            "cost" => Ok(RouteTier::Cost),
            "intelligence" => Ok(RouteTier::Intelligence),
            other => Err(AgentError::Other(format!(
                "[model.routing] tier: unknown value {other:?} (expected cost|balance|intelligence)"
            ))),
        }
    }

    /// 解析 `retry_on`；未知条目是配置错误。
    pub fn retry_classes(&self) -> AgentResult<RetryClasses> {
        let mut c = RetryClasses {
            rate_limit: false,
            server_error: false,
            timeout: false,
        };
        for item in &self.retry_on {
            match item.trim().to_ascii_lowercase().as_str() {
                "429" | "rate_limit" => c.rate_limit = true,
                "5xx" | "server_error" => c.server_error = true,
                "timeout" | "transport" => c.timeout = true,
                other => return Err(AgentError::Other(format!(
                    "[model.routing].retry_on: unknown class {other:?} (expected 429|5xx|timeout)"
                ))),
            }
        }
        Ok(c)
    }
}

/// `[model.cache]`；字段注释见 [`ModelSection`]。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct ModelCacheSection {
    pub enabled: bool,
    pub ttl_s: u64,
}

/// `ttl_s = 0` 时的默认有效期。
pub const DEFAULT_MODEL_CACHE_TTL_S: u64 = 3600;

impl Default for ModelCacheSection {
    fn default() -> Self {
        Self {
            enabled: false,
            ttl_s: DEFAULT_MODEL_CACHE_TTL_S,
        }
    }
}

impl ModelCacheSection {
    pub fn ttl(&self) -> std::time::Duration {
        std::time::Duration::from_secs(if self.ttl_s == 0 {
            DEFAULT_MODEL_CACHE_TTL_S
        } else {
            self.ttl_s
        })
    }
}

impl ModelSection {
    /// 结构性校验：profile 名非空且唯一、routing 引用的 profile 存在、`retry_on` 可解析。
    /// 无 `[[model.profiles]]` 时 routing 只能引用 `default`（旧配置映射名）。
    pub fn validate(&self) -> AgentResult<()> {
        let mut names = std::collections::HashSet::new();
        for p in &self.profiles {
            if p.name == crate::model_routing::AUTO_PROFILE_NAME {
                return Err(AgentError::Other(format!(
                    "[[model.profiles]] name {:?} is reserved (use ModelSpec.profile = \"auto\" for task routing)",
                    p.name
                )));
            }
            if p.name.is_empty() {
                return Err(AgentError::Other(
                    "[[model.profiles]] name must not be empty".into(),
                ));
            }
            if !names.insert(p.name.as_str()) {
                return Err(AgentError::Other(format!(
                    "[[model.profiles]] duplicate name {:?}",
                    p.name
                )));
            }
            if p.provider.trim().is_empty() {
                return Err(AgentError::Other(format!(
                    "[[model.profiles]] {}: provider is required",
                    p.name
                )));
            }
            if p.model_id.trim().is_empty() && p.provider.trim() != "cursor" {
                return Err(AgentError::Other(format!(
                    "[[model.profiles]] {}: model_id is required (cursor may omit for account default)",
                    p.name
                )));
            }
        }
        if self.profiles.is_empty() {
            names.insert(LEGACY_PROFILE_NAME);
        }
        let check = |field: &str, name: &str| -> AgentResult<()> {
            if !name.is_empty() && !names.contains(name) {
                return Err(AgentError::Other(format!(
                    "[model.routing].{field} references unknown profile {name:?}"
                )));
            }
            Ok(())
        };
        check("default", &self.routing.default)?;
        check("subagent", &self.routing.subagent)?;
        check("summarize", &self.routing.summarize)?;
        check("query_refine", &self.routing.query_refine)?;
        for f in &self.routing.fallbacks {
            check("fallbacks", f)?;
        }
        let b = &self.routing.by_approval_mode;
        check("by_approval_mode.ask", &b.ask)?;
        check("by_approval_mode.auto", &b.auto)?;
        check("by_approval_mode.read_only", &b.read_only)?;
        check("by_approval_mode.plan", &b.plan)?;
        check("by_approval_mode.debug", &b.debug)?;
        for c in &self.routing.candidates {
            check("candidates", c)?;
        }
        self.routing.route_mode()?;
        self.routing.route_tier()?;
        if !(0.0..=100.0).contains(&self.routing.switch_margin) {
            return Err(AgentError::Other(
                "[model.routing] switch_margin must be within 0..=100".into(),
            ));
        }
        let s = &self.routing.by_stage;
        check("by_stage.explore", &s.explore)?;
        check("by_stage.execute", &s.execute)?;
        let k = &self.routing.by_subagent_kind;
        check("by_subagent_kind.explore", &k.explore)?;
        check("by_subagent_kind.general", &k.general)?;
        self.routing.retry_classes()?;
        Ok(())
    }
}

/// 权限规则。规则语法（大小写敏感，`*` 通配任意字符）：
///
/// | 前缀 | 匹配对象 | 示例 |
/// |------|----------|------|
/// | `tool:` | 完整工具名 | `tool:builtin:apply_patch` |
/// | `shell:` | `run_terminal` 的 `command` 字段 | `shell:cargo *`、`shell:git status` |
///
/// 优先级：硬 denylist > `deny` > mode=read_only 拒写 > `allow` > 只读放行 > mode。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PermissionsSection {
    /// `auto`（默认）| `ask` | `read_only` | `plan`。
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default)]
    pub allow: Vec<String>,
    #[serde(default)]
    pub deny: Vec<String>,
    /// 联网工具（内置搜索/抓取）是否需要手动确认；默认 true。
    /// false 时联网整体免确认（仍受 allow/deny 与沙箱只读约束）。
    #[serde(default = "default_true")]
    pub network_confirm: bool,
    /// 联网免确认域名白名单（仅对参数中可解析出目标域名的联网工具生效）：
    /// `example.com` 放行该域及其全部子域；`*.example.com` 仅放行子域。
    #[serde(default)]
    pub network_allow_domains: Vec<String>,
}

fn default_mode() -> String {
    "auto".into()
}

impl Default for PermissionsSection {
    fn default() -> Self {
        Self {
            mode: default_mode(),
            allow: Vec::new(),
            deny: Vec::new(),
            network_confirm: true,
            network_allow_domains: Vec::new(),
        }
    }
}

impl PermissionsSection {
    /// 解析 `mode`；非法值视为配置错误（不静默回退，避免误放行）。
    pub fn approval_mode(&self) -> AgentResult<crate::ports::policy::ApprovalMode> {
        use crate::ports::policy::ApprovalMode;
        match self.mode.as_str() {
            "ask" => Ok(ApprovalMode::Ask),
            "auto" => Ok(ApprovalMode::Auto),
            "read_only" | "readonly" => Ok(ApprovalMode::ReadOnly),
            "plan" => Ok(ApprovalMode::Plan),
            "debug" => Ok(ApprovalMode::Debug),
            other => Err(AgentError::Other(format!(
                "[permissions].mode must be ask|auto|read_only|plan|debug, got {other:?}"
            ))),
        }
    }

    /// Plan 批准后续接 Run 的审批模式：配置默认为 Ask / Auto 时沿用；默认本身是只读 / Plan
    /// 时回到 Ask（续接 Run 必须能写，否则计划永远执行不了）。
    pub fn plan_continuation_mode(&self) -> AgentResult<crate::ports::policy::ApprovalMode> {
        use crate::ports::policy::ApprovalMode;
        Ok(match self.approval_mode()? {
            ApprovalMode::Auto => ApprovalMode::Auto,
            ApprovalMode::Ask
            | ApprovalMode::ReadOnly
            | ApprovalMode::Plan
            | ApprovalMode::Debug => ApprovalMode::Ask,
        })
    }
}

/// `[security]`：安全闸门配置。
///
/// 与 `[permissions]` 的分工：`[permissions]` 决定「**要不要审批**」，
/// `[security]` 决定「**这个动作本身危险吗**」。两者正交——审批档位设成
/// 「自动放行」不会静默吃掉这里的 `confirm`，`[permissions].allow` 也不能解除
/// 这里的 `deny`。
///
/// ```toml
/// [security]
/// protect_reads = false            # 受保护路径是否也拦「读」；默认只管写与删
/// file_scope = "workspace"         # 新任务默认文件边界：workspace | read_only | unrestricted
/// auto_edit = false                # 工作区内写入 / 改名 / 删除免确认（受保护路径仍拒绝）
/// trash_first = true               # 删除默认移入回收站，可回滚
/// network_tools = true             # 允许联网搜索 / 抓取
/// mcp_grant = true                 # 外部工具逐个授权
/// trust_mcp_readonly = false       # 是否信任外部工具自报的「只读」标注
/// ext_source = "local"             # 扩展与技能来源：local | signed | all
/// audit_keep_days = 30             # 本机审计日志保留天数；0 = 永久
///
/// [security.gates]                 # 逐闸门启停；硬拒与自我保护不建议关闭
/// hard_deny = true
/// self_protect = true
/// protected_paths = true
/// shell_scope = true               # shell 命令触及工作区外路径时逐次确认
/// supply_chain = true
/// system_ops = true
/// egress = true
/// delete_budget = true
///
/// [security.protected]
/// extra = ["D:\\secrets", "*.tfstate"]   # 只能加严：追加受保护路径，不能解除内置清单
///
/// [security.delete_budget]
/// max_files_per_run = 20           # 一次 Run 内累计删除上限；0 = 不限制
/// enforcement = "confirm"          # confirm | deny
///
/// [security.supply_chain]          # 每一项 true = 该类动作逐次确认
/// net_script = true                # 联网下载后执行脚本
/// pkg_script = true                # 装包 / 构建脚本
/// git_hook = true                  # 安装 git 钩子
/// cron_task = true                 # 定时任务
/// auto_start = true                # 开机自启与启动项
///
/// [security.system_ops]
/// privilege = true                 # 提权
/// sys_pkg = true                   # 全局装卸系统软件
/// env_var = true                   # 改系统环境变量
///
/// [security.egress]
/// outbound_confirm = true          # 主动外发数据需确认
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecuritySection {
    #[serde(default)]
    pub gates: SecurityGatesSection,
    /// 受保护路径是否也拦「读」。默认 false：读 `~/.ssh` 做排查是常见动作。
    #[serde(default)]
    pub protect_reads: bool,
    #[serde(default)]
    pub protected: SecurityProtectedSection,
    #[serde(default)]
    pub delete_budget: DeleteBudgetSection,
    #[serde(default)]
    pub supply_chain: SupplyChainSection,
    #[serde(default)]
    pub system_ops: SystemOpsSection,
    #[serde(default)]
    pub egress: EgressSection,
    /// 新任务默认的文件边界：`workspace`（仅工作区）| `read_only`（只读）| `unrestricted`（不限制）。
    /// 会话内的沙箱档位可临时覆盖，但不会写回这里。
    #[serde(default = "default_file_scope")]
    pub file_scope: String,
    /// 工作区内的写入 / 改名 / 删除是否免确认。受保护路径仍然拒绝。
    #[serde(default)]
    pub auto_edit: bool,
    /// 删除是否默认移入回收站（可回滚）；false 时直接永久删除。
    #[serde(default = "default_true")]
    pub trash_first: bool,
    /// 是否允许联网搜索 / 抓取。false 时这两类工具直接不可用。
    #[serde(default = "default_true")]
    pub network_tools: bool,
    /// shell 命令白名单：**首词**命中即豁免「无法判定写目标」的逐次确认。
    ///
    /// 用于抵消 fail-closed 带来的打扰（构建 / 查询类命令不该每次弹卡）。语义刻意
    /// 保守，见 `laji-security` 的同名匹配：只认**单条简单语句**，含 `;` `&&` `|`
    /// 重定向或变量的命令一律不豁免——子串匹配可被 `git status; rm -rf /` 绕过。
    ///
    /// 它豁免的只是「判不出来」，**不豁免**已明确识别出的工作区外路径。
    #[serde(default = "default_shell_allowlist")]
    pub shell_allowlist: Vec<String>,
    /// 外部（MCP）工具是否逐个授权：首次调用需确认，工具定义变更后重新确认。
    #[serde(default = "default_true")]
    pub mcp_grant: bool,
    /// 是否信任外部工具自报的「只读」标注。该标注由 server 自述、可伪造，默认不信任。
    #[serde(default)]
    pub trust_mcp_readonly: bool,
    /// 扩展与技能的可加载来源：`local`（仅本地目录）| `signed`（本地 + 已验证签名）
    /// | `all`（不限制来源）。
    #[serde(default = "default_ext_source")]
    pub ext_source: String,
    /// 本机审计日志保留天数；`0` = 永久保留。
    #[serde(default = "default_audit_keep_days")]
    pub audit_keep_days: u32,
}

fn default_file_scope() -> String {
    "workspace".into()
}

fn default_ext_source() -> String {
    "local".into()
}

fn default_audit_keep_days() -> u32 {
    30
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecurityGatesSection {
    #[serde(default = "default_true")]
    pub hard_deny: bool,
    #[serde(default = "default_true")]
    pub self_protect: bool,
    #[serde(default = "default_true")]
    pub protected_paths: bool,
    /// shell 命令触碰工作区之外的路径是否逐次确认。
    #[serde(default = "default_true")]
    pub shell_scope: bool,
    #[serde(default = "default_true")]
    pub supply_chain: bool,
    #[serde(default = "default_true")]
    pub system_ops: bool,
    #[serde(default = "default_true")]
    pub egress: bool,
    #[serde(default = "default_true")]
    pub delete_budget: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SecurityProtectedSection {
    /// 追加受保护路径；相对路径按工作区解析，`~` 前缀按家目录解析，
    /// 不含分隔符的裸名按文件名匹配（如 `*.tfstate`）。
    #[serde(default)]
    pub extra: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeleteBudgetSection {
    #[serde(default = "default_delete_budget")]
    pub max_files_per_run: u32,
    #[serde(default = "default_confirm")]
    pub enforcement: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SupplyChainSection {
    #[serde(default = "default_true")]
    pub net_script: bool,
    #[serde(default = "default_true")]
    pub pkg_script: bool,
    #[serde(default = "default_true")]
    pub git_hook: bool,
    #[serde(default = "default_true")]
    pub cron_task: bool,
    #[serde(default = "default_true")]
    pub auto_start: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SystemOpsSection {
    #[serde(default = "default_true")]
    pub privilege: bool,
    #[serde(default = "default_true")]
    pub sys_pkg: bool,
    #[serde(default = "default_true")]
    pub env_var: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EgressSection {
    #[serde(default = "default_true")]
    pub outbound_confirm: bool,
}

impl Default for SecuritySection {
    fn default() -> Self {
        Self {
            gates: SecurityGatesSection::default(),
            protect_reads: false,
            protected: SecurityProtectedSection::default(),
            delete_budget: DeleteBudgetSection::default(),
            supply_chain: SupplyChainSection::default(),
            system_ops: SystemOpsSection::default(),
            egress: EgressSection::default(),
            file_scope: default_file_scope(),
            auto_edit: false,
            trash_first: true,
            network_tools: true,
            shell_allowlist: default_shell_allowlist(),
            mcp_grant: true,
            trust_mcp_readonly: false,
            ext_source: default_ext_source(),
            audit_keep_days: default_audit_keep_days(),
        }
    }
}

impl Default for SecurityGatesSection {
    fn default() -> Self {
        Self {
            hard_deny: true,
            self_protect: true,
            protected_paths: true,
            shell_scope: true,
            supply_chain: true,
            system_ops: true,
            egress: true,
            delete_budget: true,
        }
    }
}

impl Default for DeleteBudgetSection {
    fn default() -> Self {
        Self {
            max_files_per_run: default_delete_budget(),
            enforcement: default_confirm(),
        }
    }
}

impl Default for SupplyChainSection {
    fn default() -> Self {
        Self {
            net_script: true,
            pkg_script: true,
            git_hook: true,
            cron_task: true,
            auto_start: true,
        }
    }
}

impl Default for SystemOpsSection {
    fn default() -> Self {
        Self {
            privilege: true,
            sys_pkg: true,
            env_var: true,
        }
    }
}

impl Default for EgressSection {
    fn default() -> Self {
        Self {
            outbound_confirm: true,
        }
    }
}

fn default_delete_budget() -> u32 {
    20
}

fn default_confirm() -> String {
    "confirm".into()
}

/// `[daemon]`：进程级开关与监听传输。
///
/// ```toml
/// [daemon]
/// audit_log = true            # 写 audit.jsonl；关闭后仍保留 SQLite 事件
/// model_interaction_log = true # 开发诊断：每轮 agent↔模型交互写入 model-interactions/<session_root>.jsonl
///                             # debug 构建默认 true；release 默认 false；可用 LAJI_MODEL_INTERACTION_LOG 覆盖
/// memory_ops_log = true       # mens0 recall/写入/CommitSession/注入 审计：memory-ops/<session_root>.jsonl（默认开，UI 的「为什么记住了这条」读它；用 LAJI_MEMORY_OPS_LOG=0 关）
///                             # 默认同 model_interaction_log；LAJI_MEMORY_OPS_LOG=0|1 可覆盖
/// listen = "auto"             # auto | unix | tcp | pipe
///                             #   auto：Unix 平台 = unix，Windows = tcp
///                             #   unix：$XDG_RUNTIME_DIR/laji/daemon.sock（0600）；Windows 不可用
///                             #   tcp： 回环 TCP + 每次启动随机 token（全平台）
///                             #   pipe：\\.\pipe\laji-<hash> 命名管道；仅 Windows
/// tcp_bind = "127.0.0.1:0"    # listen = tcp 时的绑定地址；必须是回环地址；端口 0 = 由内核分配
/// spawn_timeout_ms = 10000    # 客户端拉起 daemon 后等待端点文件出现且 Ping 成功的上限（毫秒）；0 = 使用默认
/// ```
///
/// 实际地址写入 `runtime_dir()/daemon.endpoint`，客户端从该文件发现 daemon（见 `transport`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct DaemonSection {
    /// 是否写 `audit.jsonl`；默认开。关闭后仍保留 SQLite 事件。
    pub audit_log: bool,
    /// 是否写 `model-interactions/<session_root>.jsonl`（完整 request/response，开发诊断用）。
    /// debug 构建默认 true，release 默认 false；`LAJI_MODEL_INTERACTION_LOG=0|1` 可覆盖。
    pub model_interaction_log: bool,
    /// 是否写 `memory-ops/<session_root>.jsonl`（mens0 recall / retain / commit 审计）。
    pub memory_ops_log: bool,
    /// 监听传输：`auto`（默认）| `unix` | `tcp` | `pipe`；解析见 [`crate::transport::ListenMode`]。
    pub listen: String,
    /// `listen = "tcp"` 时的绑定地址；默认 `127.0.0.1:0`（随机端口）。非回环地址启动失败。
    pub tcp_bind: String,
    /// 客户端拉起 daemon 后的等待上限（毫秒）；默认 10000，0 = 默认。
    pub spawn_timeout_ms: u64,
    /// `state.db` 会话保留天数：默认 30；0 = 永不删。
    ///
    /// `run_events` 是只增表（一轮长任务就能写十几万行），库只长不缩时任何重查询都会
    /// 把 UI 拖成未响应。设成 N 后，daemon 启动时按会话粒度删掉最后活动早于 N 天的会话
    /// （连带它的 `run_events` / checkpoints / 摘要）。真要回收磁盘空洞还需离线 VACUUM。
    pub state_keep_days: u32,
    /// 保留期清理是否放到后台：默认 true。
    ///
    /// 删一个会话可能涉及十几万行、单个事务几十毫秒到几秒；卡在启动路径上就会把首次响应
    /// 拖成「未响应」，而那正是要解决的问题本身。设 false 则启动时同步清完再继续（旧行为，
    /// 只在需要确定性的场景用）。
    pub prune_in_background: bool,
    /// 会话结论（`workspace_session_summaries`）保留天数：默认 0 = 永不删。
    ///
    /// 时间线是原始事件流，量大且随时可重现；结论是「这场会话干了什么」的唯一记录，
    /// 也是记忆注入的数据源。所以两者不该用同一个时钟：保留期到了删时间线，结论跟着
    /// `summary_keep_days` 自己的钟走。
    ///
    /// 需要迁移 23（摘要表的 `latest_run_id` 已不再带外键约束，否则删 runs 会被它拦住）。
    pub summary_keep_days: u32,
}

/// `spawn_timeout_ms` 默认值：Windows 冷启动（进程创建 + SQLite 迁移 + MCP 拉起）比 Unix 慢，
/// 5 s 在低配机器上会误判失败。
pub const DEFAULT_SPAWN_TIMEOUT_MS: u64 = 10_000;
pub const DEFAULT_TCP_BIND: &str = "127.0.0.1:0";

impl Default for DaemonSection {
    fn default() -> Self {
        Self {
            audit_log: true,
            model_interaction_log: cfg!(debug_assertions),
            memory_ops_log: true,
            listen: "auto".into(),
            tcp_bind: DEFAULT_TCP_BIND.into(),
            spawn_timeout_ms: DEFAULT_SPAWN_TIMEOUT_MS,
            state_keep_days: 30,
            prune_in_background: true,
            summary_keep_days: 0,
        }
    }
}

impl DaemonSection {
    /// 是否写 memory-ops JSONL（config + `LAJI_MEMORY_OPS_LOG`）。
    pub fn memory_ops_log_enabled(&self) -> bool {
        if let Ok(v) = std::env::var("LAJI_MEMORY_OPS_LOG") {
            let v = v.trim();
            if matches!(v, "0" | "false" | "no" | "off") {
                return false;
            }
            if matches!(v, "1" | "true" | "yes" | "on") {
                return true;
            }
        }
        self.memory_ops_log
    }

    /// 是否启用 agent↔模型交互 JSONL 日志（config + 环境变量）。
    pub fn model_interaction_log_enabled(&self) -> bool {
        if let Ok(v) = std::env::var("LAJI_MODEL_INTERACTION_LOG") {
            let v = v.trim();
            if matches!(v, "0" | "false" | "no" | "off") {
                return false;
            }
            if matches!(v, "1" | "true" | "yes" | "on") {
                return true;
            }
        }
        self.model_interaction_log
    }

    pub fn listen_mode(&self) -> AgentResult<crate::transport::ListenMode> {
        crate::transport::ListenMode::parse(&self.listen)
    }

    /// 解析并校验 `tcp_bind`（必须回环）。
    pub fn tcp_bind_addr(&self) -> AgentResult<std::net::SocketAddr> {
        let addr: std::net::SocketAddr = self.tcp_bind.trim().parse().map_err(|e| {
            AgentError::Other(format!(
                "[daemon].tcp_bind {:?} is not a socket address: {e}",
                self.tcp_bind
            ))
        })?;
        crate::transport::validate_loopback(&addr)?;
        Ok(addr)
    }

    pub fn spawn_timeout(&self) -> std::time::Duration {
        std::time::Duration::from_millis(if self.spawn_timeout_ms == 0 {
            DEFAULT_SPAWN_TIMEOUT_MS
        } else {
            self.spawn_timeout_ms
        })
    }

    /// 结构性校验：listen / tcp_bind 都能解析；在 daemon 启动早期调用。
    pub fn validate(&self) -> AgentResult<()> {
        self.listen_mode()?.resolve()?;
        self.tcp_bind_addr()?;
        Ok(())
    }
}

/// 读取配置文件。
///
/// - 文件不存在 → `Ok(Default)`（首次使用无需配置）；
/// - 文件存在但不可读 / TOML 非法 → `Err`。静默回退默认值会让用户误以为
///   自己的 provider 配置已生效，因此这里必须显式报错。
pub fn load_config_file() -> AgentResult<AgentConfigFile> {
    let path = config_file_path();
    if !path.exists() {
        return Ok(AgentConfigFile::default());
    }
    let text = std::fs::read_to_string(&path)
        .map_err(|e| AgentError::Other(format!("read {}: {e}", path.display())))?;
    let cfg: AgentConfigFile = toml::from_str(&text)
        .map_err(|e| AgentError::Other(format!("parse {}: {e}", path.display())))?;
    cfg.runtime.validate()?;
    cfg.planner.validate()?;
    cfg.rag.validate()?;
    Ok(cfg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gates_section_parses_and_falls_back_to_safe_defaults() {
        let cfg: AgentConfigFile = toml::from_str(
            r#"
[context.gates]
clear_every_turn = false
"#,
        )
        .unwrap();
        assert!(!cfg.context.gates.clear_every_turn);
        assert!(
            cfg.context.gates.pull_cleared_result,
            "未写到的项应保持默认开"
        );
        assert!(cfg.context.gates.clear_tool_results);
    }

    #[test]
    fn gates_section_defaults_keep_clear_and_its_pull() {
        let gates = GatesSection::default();
        assert!(gates.clear_every_turn, "清闸默认每轮执行");
        assert!(gates.clear_tool_results);
        assert!(
            gates.pull_cleared_result,
            "拉回被清原文是清闸的配套，默认开"
        );
    }

    #[test]
    fn memory_section_induction_defaults() {
        let m = MemorySection::default();
        assert!(!m.induction_enabled, "LLM 画像归纳默认关");
        assert_eq!(m.induction_interval_hours, 24);
        assert_eq!(m.induction_min_sessions, 20);
        assert_eq!(m.induction_daily_max_runs, 1);
        assert_eq!(m.induction_auto_promote_min_confidence, 0.85);
        assert_eq!(m.induction_max_input_chars, 12000);
        assert_eq!(m.induction_timeout_secs, 60);
        assert!(m.induction_model.is_empty(), "空 = 取 daemon 默认轻量模型");
    }

    #[test]
    fn capabilities_section_parses_and_validates() {
        let cfg: AgentConfigFile = toml::from_str(
            r#"
[capabilities]
default_preset = "read-only-probe"

[[capabilities.presets]]
name = "read-only-probe"
tools_allow = ["builtin:read_*"]
approval_mode = "read_only"
"#,
        )
        .unwrap();
        cfg.capabilities.validate().unwrap();
        assert!(cfg.capabilities.resolve("read-only-probe").is_some());
    }

    #[test]
    fn mcp_section_parses_and_validates() {
        let cfg: AgentConfigFile = toml::from_str(
            r#"
[[mcp.servers]]
name = "fs"
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
kind = "read_only"
env = { TOKEN = "${TOKEN}" }
"#,
        )
        .unwrap();
        cfg.mcp.validate().unwrap();
        let s = &cfg.mcp.servers[0];
        assert_eq!(
            s.tool_kind().unwrap(),
            crate::ports::tool::ToolKind::ReadOnly
        );
        assert_eq!(s.timeout(), std::time::Duration::from_secs(60));
        assert!(!s.trust_annotations);
    }

    #[test]
    fn runtime_subagent_wall_clock_defaults_and_overrides() {
        let cfg: AgentConfigFile =
            toml::from_str("[runtime]\nsubagent_max_wall_seconds = 120\n").unwrap();
        assert_eq!(cfg.runtime.subagent_max_wall_seconds, 120);
        cfg.runtime.validate().unwrap();

        let zero: AgentConfigFile =
            toml::from_str("[runtime]\nsubagent_max_wall_seconds = 0\n").unwrap();
        assert_eq!(zero.runtime.subagent_max_wall_seconds, 0);
        zero.runtime.validate().unwrap();

        assert_eq!(RuntimeSection::default().subagent_max_wall_seconds, 600);
        assert_eq!(RuntimeSection::default().subagent_max_output_tokens, 8192);
        assert_eq!(RuntimeSection::default().max_subagent_depth, 2);
        assert_eq!(
            RuntimeSection::default().max_detached_subagents_per_parent,
            4
        );
        assert_eq!(RuntimeSection::default().turn_start_timeout_secs, 120);
        assert_eq!(RuntimeSection::default().run_stall_timeout_secs, 1800);
        assert_eq!(RuntimeSection::default().tool_timeout_secs, 120);
        assert_eq!(RuntimeSection::default().model_connect_timeout_secs, 120);
        assert_eq!(RuntimeSection::default().memory_sync_timeout_secs, 30);
        assert_eq!(RuntimeSection::default().max_concurrent_runs, 4);
        assert_eq!(
            RuntimeSection::default().approval_timeout_secs,
            APPROVAL_TIMEOUT_MAX_SECS
        );
    }

    #[test]
    fn approval_timeout_caps_at_five_minutes() {
        let cfg: AgentConfigFile =
            toml::from_str("[runtime]\napproval_timeout_secs = 60\n").unwrap();
        assert_eq!(cfg.runtime.approval_timeout_secs, 60);
        assert_eq!(cfg.runtime.approval_timeout_capped(), 60);
        cfg.runtime.validate().unwrap();

        // 写大了也只按硬上限走（5 分钟）。
        let big: AgentConfigFile =
            toml::from_str("[runtime]\napproval_timeout_secs = 3600\n").unwrap();
        assert_eq!(
            big.runtime.approval_timeout_capped(),
            APPROVAL_TIMEOUT_MAX_SECS
        );
        assert_eq!(APPROVAL_TIMEOUT_MAX_SECS, 300);

        // 0 = 只用本 Run 的墙钟预算（旧行为）。
        let zero: AgentConfigFile =
            toml::from_str("[runtime]\napproval_timeout_secs = 0\n").unwrap();
        assert_eq!(zero.runtime.approval_timeout_capped(), 0);
    }

    #[test]
    fn context_and_index_sections_default_and_override() {
        let cfg: AgentConfigFile = toml::from_str(
            r#"
[context]
compact_at_tokens = 0
repo_map_tokens = 1234

[index]
embeddings = true
window_overlap = 5
"#,
        )
        .unwrap();
        assert_eq!(cfg.context.compact_at_tokens, 0);
        assert_eq!(cfg.context.repo_map_tokens, 1234);
        assert_eq!(
            cfg.context.rules_tokens,
            ContextSection::default().rules_tokens
        );
        assert!(cfg.index.embeddings);
        assert_eq!(cfg.index.window_lines, 60);
        cfg.index.validate().unwrap();

        let bad: AgentConfigFile = toml::from_str("[index]\nwindow_overlap = 60\n").unwrap();
        assert!(bad
            .index
            .validate()
            .unwrap_err()
            .to_string()
            .contains("window_overlap"));
        assert!(AgentConfigFile::default().index.enabled);
    }

    #[test]
    fn daemon_and_tools_sections_default_and_validate() {
        let cfg = AgentConfigFile::default();
        assert!(cfg.daemon.audit_log);
        assert_eq!(cfg.daemon.model_interaction_log, cfg!(debug_assertions));
        assert_eq!(cfg.daemon.listen, "auto");
        assert_eq!(cfg.daemon.tcp_bind, DEFAULT_TCP_BIND);
        assert_eq!(
            cfg.daemon.spawn_timeout(),
            std::time::Duration::from_millis(DEFAULT_SPAWN_TIMEOUT_MS)
        );
        cfg.daemon.validate().unwrap();
        assert_eq!(
            cfg.tools.shell.windows_shell().unwrap(),
            WindowsShell::PowerShell
        );

        let cfg: AgentConfigFile = toml::from_str(
            r#"
[daemon]
audit_log = false
listen = "tcp"
tcp_bind = "127.0.0.1:0"
spawn_timeout_ms = 0

[tools.shell]
windows = "cmd"
"#,
        )
        .unwrap();
        assert!(!cfg.daemon.audit_log);
        cfg.daemon.validate().unwrap();
        assert_eq!(
            cfg.daemon.spawn_timeout(),
            std::time::Duration::from_millis(DEFAULT_SPAWN_TIMEOUT_MS)
        );
        assert_eq!(cfg.tools.shell.windows_shell().unwrap(), WindowsShell::Cmd);
        assert!(cfg.tools.shell_guard.enforce_dedicated_file_tools);
        assert!(cfg.tools.shell_guard.allow_piped_reads);

        let cfg: AgentConfigFile =
            toml::from_str("[tools.shell_guard]\nenforce_dedicated_file_tools = false\n").unwrap();
        assert!(!cfg.tools.shell_guard.enforce_dedicated_file_tools);

        let bad: AgentConfigFile = toml::from_str("[daemon]\nlisten = \"udp\"\n").unwrap();
        assert!(bad
            .daemon
            .validate()
            .unwrap_err()
            .to_string()
            .contains("listen"));
        let bad: AgentConfigFile =
            toml::from_str("[daemon]\nlisten = \"tcp\"\ntcp_bind = \"0.0.0.0:7000\"\n").unwrap();
        assert!(bad
            .daemon
            .validate()
            .unwrap_err()
            .to_string()
            .contains("loopback"));
        let bad: AgentConfigFile = toml::from_str("[tools.shell]\nwindows = \"bash\"\n").unwrap();
        assert!(bad.tools.shell.windows_shell().is_err());
    }

    #[test]
    fn runtime_section_defaults_validate_and_plan_mode_parses() {
        let cfg = AgentConfigFile::default();
        assert_eq!(cfg.runtime.max_parallel_tools, 2);
        assert_eq!(cfg.runtime.max_subagent_depth, 2);
        assert_eq!(cfg.context.injection_mode, ContextInjectionMode::Lazy);
        assert_eq!(cfg.context.pre_turn_snip, true);
        assert_eq!(cfg.context.skip_unchanged_dynamic, true);
        assert_eq!(cfg.context.slim_tool_schema, true);
        assert_eq!(cfg.context.pre_query_maintenance, true);
        assert_eq!(
            cfg.context.pre_query_tool_compress,
            PreQueryToolCompress::Pressure
        );
        assert_eq!(cfg.context.memory_tokens, 1_000);
        assert_eq!(cfg.context.repo_map_tokens, 0);
        assert_eq!(cfg.context.snippets_tokens, 0);
        assert_eq!(cfg.context.snapshot_entries, 0);
        assert_eq!(cfg.context.compact_at_tokens, 0);
        assert_eq!(cfg.context.open_files_tokens, 300);
        cfg.runtime.validate().unwrap();
        let bad: AgentConfigFile = toml::from_str("[runtime]\nmax_parallel_tools = 0\n").unwrap();
        assert!(bad.runtime.validate().is_err());

        let plan: AgentConfigFile = toml::from_str("[permissions]\nmode = \"plan\"\n").unwrap();
        assert_eq!(
            plan.permissions.approval_mode().unwrap(),
            crate::ports::policy::ApprovalMode::Plan
        );
        assert_eq!(
            plan.permissions.plan_continuation_mode().unwrap(),
            crate::ports::policy::ApprovalMode::Ask
        );
        let auto: AgentConfigFile = toml::from_str("[permissions]\nmode = \"auto\"\n").unwrap();
        assert_eq!(
            auto.permissions.plan_continuation_mode().unwrap(),
            crate::ports::policy::ApprovalMode::Auto
        );
    }

    #[test]
    fn mcp_http_transport_and_auth_validate() {
        let cfg: AgentConfigFile = toml::from_str(
            r#"
[[mcp.servers]]
name = "remote"
transport = "http"
url = "https://mcp.example.com/mcp"
headers = { X-Org = "${ORG}" }
auth = { type = "bearer", token_env = "MCP_TOKEN" }
reconnect_max_attempts = 0
"#,
        )
        .unwrap();
        cfg.mcp.validate().unwrap();
        let s = &cfg.mcp.servers[0];
        assert_eq!(s.transport_kind().unwrap(), McpTransportKind::Http);
        assert_eq!(s.auth.as_ref().unwrap().token_env, "MCP_TOKEN");
        assert_eq!(s.reconnect_max_attempts, 0);
        assert_eq!(
            s.reconnect_backoff(),
            std::time::Duration::from_millis(DEFAULT_MCP_RECONNECT_BACKOFF_MS)
        );
        // 旧配置：无 transport 字段 = stdio，默认不自动重连。
        let legacy: AgentConfigFile =
            toml::from_str("[[mcp.servers]]\nname = \"a\"\ncommand = \"x\"\n").unwrap();
        legacy.mcp.validate().unwrap();
        assert_eq!(
            legacy.mcp.servers[0].transport_kind().unwrap(),
            McpTransportKind::Stdio
        );
        assert_eq!(
            legacy.mcp.servers[0].reconnect_max_attempts,
            DEFAULT_MCP_RECONNECT_ATTEMPTS
        );

        let no_url: AgentConfigFile =
            toml::from_str("[[mcp.servers]]\nname = \"a\"\ntransport = \"http\"\n").unwrap();
        assert!(no_url
            .mcp
            .validate()
            .unwrap_err()
            .to_string()
            .contains("url"));
        let no_cmd: AgentConfigFile = toml::from_str("[[mcp.servers]]\nname = \"a\"\n").unwrap();
        assert!(no_cmd
            .mcp
            .validate()
            .unwrap_err()
            .to_string()
            .contains("command"));
        let bad_transport: AgentConfigFile = toml::from_str(
            "[[mcp.servers]]\nname = \"a\"\ntransport = \"ws\"\nurl = \"http://x\"\n",
        )
        .unwrap();
        assert!(bad_transport
            .mcp
            .validate()
            .unwrap_err()
            .to_string()
            .contains("transport"));
        let oauth: AgentConfigFile = toml::from_str(
            "[[mcp.servers]]\nname = \"a\"\ntransport = \"http\"\nurl = \"http://x\"\nauth = { type = \"oauth\" }\n",
        )
        .unwrap();
        oauth.mcp.validate().unwrap();
        let bearer_no_env: AgentConfigFile = toml::from_str(
            "[[mcp.servers]]\nname = \"a\"\ntransport = \"http\"\nurl = \"http://x\"\nauth = { type = \"bearer\" }\n",
        )
        .unwrap();
        assert!(bearer_no_env
            .mcp
            .validate()
            .unwrap_err()
            .to_string()
            .contains("token_env"));

        let bad_port: AgentConfigFile = toml::from_str(
            "[[mcp.servers]]\nname = \"a\"\ntransport = \"http\"\nurl = \"http://127.0.0.1:6667/mcp\"\n",
        )
        .unwrap();
        assert!(bad_port
            .mcp
            .validate()
            .unwrap_err()
            .to_string()
            .contains("restricted port"));
    }

    #[test]
    fn mcp_partition_valid_skips_bad_entries() {
        let cfg: AgentConfigFile = toml::from_str(
            r#"
[[mcp.servers]]
name = "good"
transport = "http"
url = "http://127.0.0.1:8080/mcp"

[[mcp.servers]]
name = "irc"
transport = "http"
url = "http://127.0.0.1:6667/mcp"

[[mcp.servers]]
name = "good"
transport = "http"
url = "http://127.0.0.1:9090/mcp"
"#,
        )
        .unwrap();
        assert!(cfg.mcp.validate().is_err());
        let (valid, invalid) = cfg.mcp.partition_valid();
        assert_eq!(valid.len(), 1);
        assert_eq!(valid[0].url, "http://127.0.0.1:8080/mcp");
        assert_eq!(invalid.len(), 2);
        assert!(invalid[0].1.contains("restricted port"));
        assert!(invalid[1].1.contains("duplicate"));
    }

    #[test]
    fn model_section_legacy_and_profiles_parse() {
        let legacy: AgentConfigFile =
            toml::from_str("[model]\nprovider = \"anthropic\"\nmodel_id = \"claude-x\"\n").unwrap();
        legacy.model.validate().unwrap();
        assert!(legacy.model.profiles.is_empty());
        assert!(!legacy.model.cache.enabled);
        assert_eq!(
            legacy.model.cache.ttl(),
            std::time::Duration::from_secs(DEFAULT_MODEL_CACHE_TTL_S)
        );
        assert_eq!(legacy.model.routing.fallback_after_failures, 1);
        assert!(legacy.model.routing.retry_classes().unwrap().server_error);

        let multi: AgentConfigFile = toml::from_str(
            r#"
[model]
reasoning_budget_tokens = 1024

[[model.profiles]]
name = "main"
provider = "anthropic"
model_id = "claude-sonnet-4-5"
supports_reasoning = true
input_price_per_m = 3.0
output_price_per_m = 15.0

[[model.profiles]]
name = "cheap"
provider = "openai_compatible"
model_id = "deepseek-chat"
api_key_env = "DEEPSEEK_API_KEY"
temperature = 0.0

[model.routing]
default = "main"
fallbacks = ["cheap"]
retry_on = ["429", "5xx"]

[model.cache]
enabled = true
ttl_s = 0
"#,
        )
        .unwrap();
        multi.model.validate().unwrap();
        assert_eq!(multi.model.profiles.len(), 2);
        assert_eq!(multi.model.profiles[1].temperature, Some(0.0));
        assert!(multi.model.profiles[1].api_key_required);
        assert!(multi.model.profiles[1].supports_tools);
        assert!(multi.model.cache.enabled);
        assert_eq!(
            multi.model.cache.ttl(),
            std::time::Duration::from_secs(DEFAULT_MODEL_CACHE_TTL_S)
        );
        assert!(!multi.model.routing.retry_classes().unwrap().timeout);
    }

    #[test]
    fn model_profile_name_only_has_to_be_non_empty() {
        let dotted: AgentConfigFile = toml::from_str(
            r#"
[[model.profiles]]
name = "groq-qwen-qwen3.6-27b"
provider = "openai_compatible"
model_id = "qwen/qwen3.6-27b"
"#,
        )
        .unwrap();
        dotted.model.validate().unwrap();

        let empty: AgentConfigFile = toml::from_str(
            r#"
[[model.profiles]]
name = ""
provider = "openai_compatible"
model_id = "qwen/qwen3.6-27b"
"#,
        )
        .unwrap();
        assert!(empty
            .model
            .validate()
            .unwrap_err()
            .to_string()
            .contains("must not be empty"));
    }

    #[test]
    fn mcp_section_rejects_bad_names_and_kinds() {
        let dup: AgentConfigFile = toml::from_str(
            r#"
[[mcp.servers]]
name = "a"
command = "x"
[[mcp.servers]]
name = "a"
command = "y"
"#,
        )
        .unwrap();
        assert!(dup
            .mcp
            .validate()
            .unwrap_err()
            .to_string()
            .contains("duplicate"));

        let bad_name: AgentConfigFile = toml::from_str(
            r#"
[[mcp.servers]]
name = "a:b"
command = "x"
"#,
        )
        .unwrap();
        assert!(bad_name.mcp.validate().is_err());

        let bad_kind: AgentConfigFile = toml::from_str(
            r#"
[[mcp.servers]]
name = "a"
command = "x"
kind = "whatever"
"#,
        )
        .unwrap();
        assert!(bad_kind
            .mcp
            .validate()
            .unwrap_err()
            .to_string()
            .contains("kind"));
    }
}
