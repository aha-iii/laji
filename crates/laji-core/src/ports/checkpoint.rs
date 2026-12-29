//! **Port**：Checkpoint（文件修改前快照）持久化，以及写类工具与 Loop 之间传递
//! 「当前 Run」的 task-local 约定。
//!
//! ## 模型
//!
//! - 一个 Run 开始时 `begin` 一个 checkpoint；Run 内每次写类工具在落盘**之前**把受影响
//!   文件的修改前内容 `snapshot` 进去。同一 checkpoint 内同一路径只保留**第一次**快照
//!   （即 Run 开始前的状态），后续调用为幂等 no-op。
//! - `restore` 不在本 trait：它需要写工作区文件，属于 edit crate 的职责；本 trait 只负责
//!   读写快照数据（`entries`）。
//! - 内容按 sha256 去重存储；实现方决定 blob 表布局。
//! - 大文件（> [`MAX_SNAPSHOT_BYTES`]）不存内容，只记录 [`SnapshotState::TooLarge`]，
//!   restore 时报告为 skipped。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;

use crate::domain::media::{MediaLimits, ToolMediaOutcome};
use crate::domain::run::{RunStatus, TodoItem};
use crate::error::AgentResult;
use crate::ports::subagent::{SubagentKind, SubagentSpawner};
use crate::stream_limits::StreamLimits;
use crate::MemoryStore;

/// 单个文件快照内容上限（字节）。超过则只记录「未快照」标记，避免 SQLite 被
/// 生成物 / 二进制大文件撑爆；restore 时该文件被跳过并在报告中列出。
pub const MAX_SNAPSHOT_BYTES: usize = 4 * 1024 * 1024;

/// checkpoint 元数据行。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckpointInfo {
    pub checkpoint_id: String,
    pub run_id: String,
    /// 快照路径相对于此根；restore 时也以它为沙箱边界。
    pub workspace_root: String,
    /// 人类可读标签（Run 的 user prompt 前缀，或 `undo: restore <id>`）。
    pub label: String,
    pub created_at_ms: i64,
    pub file_count: u32,
}

/// 快照条目的状态。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SnapshotState {
    /// 修改前文件存在，内容已保存。
    Content(Vec<u8>),
    /// 修改前文件不存在（Run 内新建）；restore 时删除。
    Absent,
    /// 修改前文件存在但超过 [`MAX_SNAPSHOT_BYTES`]，未保存内容；`size` 为原大小。
    TooLarge { size: u64 },
}

/// checkpoint 内的一条文件快照。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotEntry {
    /// 相对 `workspace_root` 的路径，`/` 分隔。
    pub rel_path: String,
    pub state: SnapshotState,
}

/// **Port**：checkpoint 存储。SQLite 为默认实现（`laji-store`）。
///
/// 所有方法为同步：实现方内部串行化连接；调用方（edit crate 的 apply）本身在写文件，
/// 不需要异步。
pub trait CheckpointStore: Send + Sync {
    /// 新建空 checkpoint，返回 id。
    fn begin(&self, run_id: &str, workspace_root: &Path, label: &str) -> AgentResult<String>;
    /// 记录 `rel_path` 修改前状态；同一 `(checkpoint_id, rel_path)` 第二次调用为 no-op。
    ///
    /// `content = None` 表示文件原本不存在。超过 [`MAX_SNAPSHOT_BYTES`] 的内容由实现方
    /// 降级为 [`SnapshotState::TooLarge`]。
    fn snapshot(
        &self,
        checkpoint_id: &str,
        rel_path: &str,
        content: Option<&[u8]>,
    ) -> AgentResult<()>;
    fn get(&self, checkpoint_id: &str) -> AgentResult<CheckpointInfo>;
    /// 某 Run 的全部 checkpoint，按创建时间升序。
    fn list(&self, run_id: &str) -> AgentResult<Vec<CheckpointInfo>>;
    /// checkpoint 的全部条目，按 `rel_path` 升序。
    fn entries(&self, checkpoint_id: &str) -> AgentResult<Vec<SnapshotEntry>>;
    /// 单个路径的快照；`Ok(None)` = 该 checkpoint 没有快照过 `rel_path`（含 checkpoint 不存在）。
    ///
    /// 默认实现基于 [`entries`](Self::entries) 线性查找；SQLite 实现改为按主键查询，
    /// 避免为读一个文件加载整个 checkpoint 的 blob。
    fn entry(&self, checkpoint_id: &str, rel_path: &str) -> AgentResult<Option<SnapshotEntry>> {
        Ok(self
            .entries(checkpoint_id)?
            .into_iter()
            .find(|e| e.rel_path == rel_path))
    }
}

/// 写类工具报告给 Loop 的单文件变更。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileChange {
    /// 相对 workspace 的路径。
    pub path: String,
    pub kind: FileChangeKind,
    pub added_lines: u32,
    pub removed_lines: u32,
    /// `kind == Renamed` 时的原路径。
    pub previous_path: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FileChangeKind {
    Created,
    Modified,
    Deleted,
    Renamed,
}

/// 工具在执行期间通过 [`RunContext::publish`] 交给 Loop 的「旁路事件」。
///
/// 工具没有事件写入器（单写入器不变量，见 `docs/ARCHITECTURE.md §4.1`），也不依赖 protocol；
/// Loop 在等待工具期间消费这些事件并转成 `RunEvent`（含持久化 / 审计）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunSideEvent {
    /// `builtin:update_todos`：整份列表替换。
    TodosUpdated(Vec<TodoItem>),
    /// 子 Run 已创建（`SubagentSpawner` 实现发出）。
    SubagentStarted {
        child_run_id: String,
        task: String,
        kind: SubagentKind,
    },
    /// 子 Run 已终结。
    SubagentFinished {
        child_run_id: String,
        status: RunStatus,
        summary_len: u32,
    },
    /// 工具执行期间的输出增量（如 shell stdout/stderr 逐行）。
    ToolOutputDelta { call_id: String, text_delta: String },
    /// 长耗时只读工具的进度心跳（索引、grep 扫描等）。
    ToolProgress {
        call_id: String,
        phase: String,
        detail: String,
        done: u32,
        total: u32,
    },
    /// 记忆写入（remember / forget / correct / digest / extract）→ `MemoryWritten` 事件。
    MemoryWritten {
        /// write / forget / correct / digest / extract
        action: String,
        /// appended / duplicate / rejected / conflict / revoked
        outcome: String,
        /// 单行记忆内容（forget 为被删原文；correct 为修正后内容）。
        note: String,
        entry_id: Option<String>,
        /// rejected / conflict 时的原因。
        reason: Option<String>,
    },
}

/// 工具级中断的处置方式（protobuf `ToolCancelMode` 的运行时镜像）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolInterruptKind {
    /// 终止该工具调用；Run 继续下一步。
    Kill,
    /// 让底层命令转入后台继续执行，工具立即返回；Run 继续下一步。
    Background,
}

/// 针对某一次 tool call 的中断请求。`call_id` 用于区分同一 Run 内的并行调用。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolInterrupt {
    pub call_id: String,
    pub kind: ToolInterruptKind,
}

/// Workspace-relative evidence carried alongside history, never sent to the model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileBaseline {
    pub rel_path: String,
    pub digest: Option<[u8; 32]>,
}

/// This run tracks the versions of attachments and file reads. Never serialize
/// these hashes into the prompt or retain a second copy of the file contents.
#[derive(Clone, Debug, Default)]
pub struct AttachmentVersions(Arc<Mutex<HashMap<PathBuf, AttachmentVersion>>>);

#[derive(Debug, PartialEq, Eq)]
enum BaselineState {
    Inherited,
    Changed,
    Persisted,
}

#[derive(Debug)]
struct AttachmentVersion {
    state: BaselineState,
    expected: Option<[u8; 32]>,
    reread: Option<([u8; 32], crate::CoverageSet)>,
}

impl AttachmentVersions {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<PathBuf, AttachmentVersion>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// A profile rebuild also renders discarded dynamic context. It must
    /// never advance the version originally shown to the model.
    pub fn record(&self, path: &Path, bytes: &[u8]) {
        self.lock()
            .entry(path.to_owned())
            .or_insert_with(|| AttachmentVersion {
                state: BaselineState::Changed,
                expected: Some(Sha256::digest(bytes).into()),
                reread: None,
            });
    }

    /// A full, newly displayed attachment can replace an inherited digest.
    /// Once the initial transcript is saved, a discarded profile rebuild
    /// must not refresh this run's guard, even for a complete file.
    pub fn record_full_attachment(&self, path: &Path, bytes: &[u8]) {
        let mut versions = self.lock();
        if versions
            .get(path)
            .is_some_and(|v| v.state != BaselineState::Inherited)
        {
            return;
        }
        versions.insert(
            path.to_owned(),
            AttachmentVersion {
                state: BaselineState::Changed,
                expected: Some(Sha256::digest(bytes).into()),
                reread: None,
            },
        );
    }

    /// Inline editor text may come from an unsaved buffer. Without an
    /// independent disk snapshot it cannot authorize replacing a file.
    pub fn require_read_if_present(&self, path: &Path) {
        self.lock()
            .entry(path.to_owned())
            .or_insert(AttachmentVersion {
                state: BaselineState::Changed,
                expected: None,
                reread: None,
            });
    }

    pub fn tracks(&self, path: &Path) -> bool {
        self.lock().contains_key(path)
    }

    pub fn matches(&self, path: &Path, bytes: Option<&[u8]>) -> bool {
        let expected = self.lock().get(path).map(|v| v.expected);
        expected.is_none_or(|v| v == bytes.map(|b| Sha256::digest(b).into()))
    }

    /// A partial read cannot authorize a whole-file overwrite. Merge pages
    /// only when their underlying bytes belong to the same version.
    pub fn observe_page(&self, path: &Path, bytes: &[u8], start: u32, end: u32, total: u32) {
        let digest = Sha256::digest(bytes).into();
        let mut versions = self.lock();
        let v = versions
            .entry(path.to_owned())
            .or_insert_with(|| AttachmentVersion {
                state: BaselineState::Changed,
                expected: Some(digest),
                reread: None,
            });
        if v.expected == Some(digest) {
            return;
        }
        if v.reread.as_ref().is_none_or(|(hash, _)| *hash != digest) {
            v.reread = Some((digest, crate::CoverageSet::default()));
        }
        if let Some((_, pages)) = &mut v.reread {
            pages.record(start, end);
            if total == 0 || pages.intervals() == [(1, total)] {
                v.expected = Some(digest);
                v.state = BaselineState::Changed;
                v.reread = None;
            }
        }
    }

    /// Record the final state only after the entire edit batch commits.
    pub fn refresh(&self, path: &Path, bytes: Option<&[u8]>) {
        let expected = bytes.map(|b| Sha256::digest(b).into());
        self.lock().insert(
            path.to_owned(),
            AttachmentVersion {
                expected,
                reread: None,
                state: BaselineState::Changed,
            },
        );
    }

    /// Only the accepted baseline survives a continuation. Partial coverage
    /// from another run cannot authorize a subsequent overwrite.
    pub fn inherit(&self, root: &Path, files: Vec<FileBaseline>) {
        let mut versions = self.lock();
        for file in files {
            let path = Path::new(&file.rel_path);
            if path.as_os_str().is_empty()
                || !path
                    .components()
                    .all(|c| matches!(c, std::path::Component::Normal(_)))
            {
                continue;
            }
            versions
                .entry(root.join(path))
                .or_insert(AttachmentVersion {
                    expected: file.digest,
                    reread: None,
                    state: BaselineState::Inherited,
                });
        }
    }

    /// Commit these changes in the same transaction as their messages.
    /// A failed transaction must terminate this run.
    pub fn take_changes(&self, root: &Path) -> Vec<FileBaseline> {
        self.lock()
            .iter_mut()
            .filter_map(|(path, v)| {
                if v.state == BaselineState::Persisted {
                    return None;
                }
                let rel_path = path.strip_prefix(root).ok()?.to_str()?.to_owned();
                v.state = BaselineState::Persisted;
                Some(FileBaseline {
                    rel_path,
                    digest: v.expected,
                })
            })
            .collect()
    }
}

/// Loop 在调用工具前设置的「当前 Run」上下文（见 [`CURRENT_RUN`]）。
///
/// - `store` / `checkpoint_id`：写类工具落盘前把修改前内容快照到此 checkpoint；
/// - `changes`：工具把成功写入的文件变更推进来，Loop 在调用结束后取走并发事件。
///   放在上下文里而不是改 `ToolInvocationResult`，是为了保持 `Tool::invoke` 与 MCP 工具
///   的结果结构不变；
/// - `side_events`：工具执行期间的旁路事件（todo 更新、子 agent 边界），Loop 在等待工具时消费；
/// - `subagent`：`builtin:spawn_subagent` 使用的 spawner；`None` = 本 Run 不允许再派生
///   （深度超限或未注入）。
#[derive(Clone)]
pub struct RunContext {
    pub attachment_versions: AttachmentVersions,
    /// Read-only visual decision service, scoped to this run. No model config is exposed to tools.
    pub desktop_observer: Option<Arc<dyn DesktopObserver>>,
    /// 完全权限档位（`SandboxPolicy::Unrestricted`）：放开 `resolve_read_path` / `resolve_write_path` 的工作区边界限制。
    pub unrestricted_fs: bool,
    pub run_id: String,
    pub checkpoint_id: String,
    pub store: Arc<dyn CheckpointStore>,
    pub changes: Arc<Mutex<Vec<FileChange>>>,
    pub side_events: Option<mpsc::UnboundedSender<RunSideEvent>>,
    pub subagent: Option<Arc<dyn SubagentSpawner>>,
    /// IDE 桥 URL（LSP）；`None` = 工具回退索引。
    pub ide_bridge_url: Option<String>,
    /// 当前正在执行的 tool call id；Loop 在 `ToolStarted` 后设置，`ToolFinished` 后清空。
    pub active_tool_call_id: Arc<Mutex<Option<String>>>,
    /// 工具级中断广播（`CancelTool`）。`None` = 未注入（单元测试、独立调用），
    /// 此时 [`RunContext::wait_tool_interrupt`] 永远 pending，工具保持原有行为。
    pub tool_interrupt: Option<tokio::sync::watch::Receiver<Option<ToolInterrupt>>>,
    /// 结构化记忆（Memory V2）；`None` = 工具回退 legacy markdown。
    pub memory: Option<Arc<dyn MemoryStore>>,
    /// StreamRun / run_terminal 体积预算；Loop 从 `[runtime.stream]` 注入。
    pub stream_limits: StreamLimits,
    /// `[runtime].sandbox=linux_bwrap`（或子 Run 的 `[runtime.subagent].sandbox`）：
    /// `run_terminal` 用 bwrap 包一层，工作区外只读由内核保证。
    pub sandbox_bwrap: bool,
    /// `linux_bwrap` 下是否同时隔离网络命名空间（`--unshare-net`）；在受限沙箱档位启用。
    pub sandbox_net_isolated: bool,
    /// `sandbox=windows_job`（Windows）：Job Object 管进程树。**不约束文件系统。**
    pub sandbox_windows_job: bool,
    /// Windows 文件系统沙箱：shell 用 Low Integrity 令牌运行，工作区树已降完整性标记。
    /// 仅在 `windows_job` 适配器确认标记成功后置位，否则保持 `false`。
    pub sandbox_windows_confine: bool,
    /// `sandbox=docker_exec`：`run_terminal` 用 `docker exec` 在该容器内执行。
    pub sandbox_docker: Option<String>,
    /// macOS Seatbelt profile 文本（`sandbox-exec -p`）；`None` = 不用 Seatbelt。
    pub sandbox_seatbelt: Option<String>,
    /// `[runtime].sandbox_extra_writable` 解析后的额外可写目录（工作区之外）。
    ///
    /// Seatbelt 已在 profile 里内联；这里保留是为了让 bwrap / docker 等
    /// 按同一份清单放开挂载，避免「macOS 能写、Linux 不能」的差异。
    pub sandbox_extra_writable: Vec<std::path::PathBuf>,
    /// 本次 Run 执行层**实际**生效的能力声明（`SandboxPort` 的决策结果）。
    ///
    /// 策略层据此决定「还要不要逐次确认工作区外写入」：`fs_write_scoped == false`
    /// 意味着内核没在挡，此时只能靠 fail-closed 的确认拦。
    pub sandbox_capability: crate::ports::sandbox::SandboxCapability,
    /// 当前 tool call 已推送的终端流式字节数（`ToolOutputDelta`）。
    terminal_stream_bytes: Arc<AtomicUsize>,
    /// 当前 Run 模型是否支持 Vision；工具读图时查询（fallback 后由 Loop 更新）。
    supports_vision: Arc<AtomicBool>,
    /// Vision 字节/数量上限；来源 `[context.media]`。
    pub media_limits: MediaLimits,
    /// 工具产出的 workspace 图片；Loop 在 tool batch 结束后合并进 messages。
    pending_tool_media: Arc<Mutex<Vec<ToolMediaOutcome>>>,
    /// Side spill 源 `call_id` → harness 主参数名（`read_tool_artifact` 展示用）。
    side_spill_origin_labels: Arc<Mutex<HashMap<String, String>>>,
}

impl RunContext {
    pub fn new(run_id: String, checkpoint_id: String, store: Arc<dyn CheckpointStore>) -> Self {
        Self {
            attachment_versions: AttachmentVersions::default(),
            run_id,
            checkpoint_id,
            store,
            changes: Arc::new(Mutex::new(Vec::new())),
            side_events: None,
            subagent: None,
            ide_bridge_url: None,
            active_tool_call_id: Arc::new(Mutex::new(None)),
            tool_interrupt: None,
            memory: None,
            stream_limits: StreamLimits::default_limits(),
            sandbox_bwrap: false,
            sandbox_net_isolated: false,
            sandbox_windows_job: false,
            sandbox_windows_confine: false,
            sandbox_docker: None,
            sandbox_seatbelt: None,
            sandbox_extra_writable: Vec::new(),
            sandbox_capability: crate::ports::sandbox::SandboxCapability::policy_only(),
            desktop_observer: None,
            unrestricted_fs: false,
            terminal_stream_bytes: Arc::new(AtomicUsize::new(0)),
            supports_vision: Arc::new(AtomicBool::new(false)),
            media_limits: MediaLimits::default(),
            pending_tool_media: Arc::new(Mutex::new(Vec::new())),
            side_spill_origin_labels: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn record_side_spill_origin(&self, call_id: &str, label: &str) {
        let trimmed = label.trim();
        if trimmed.is_empty() {
            return;
        }
        if let Ok(mut map) = self.side_spill_origin_labels.lock() {
            map.insert(call_id.to_string(), trimmed.to_string());
        }
    }

    pub fn lookup_side_spill_origin(&self, call_id: &str) -> Option<String> {
        self.side_spill_origin_labels
            .lock()
            .ok()
            .and_then(|map| map.get(call_id).cloned())
    }

    /// 注入 Media Plane 运行时参数（Loop 在 Run 开始时从 model + `[context.media]` 填入）。
    pub fn with_media(mut self, supports_vision: bool, limits: MediaLimits) -> Self {
        self.supports_vision
            .store(supports_vision, Ordering::Relaxed);
        self.media_limits = limits;
        self
    }

    pub fn supports_vision(&self) -> bool {
        self.supports_vision.load(Ordering::Relaxed)
    }

    pub fn set_supports_vision(&self, enabled: bool) {
        self.supports_vision.store(enabled, Ordering::Relaxed);
    }

    /// 登记工具读图/截图/生图结果；Loop 在 turn 末 `take_pending_tool_media` 合并。
    pub fn record_tool_media(&self, outcome: ToolMediaOutcome) -> bool {
        match self.pending_tool_media.lock() {
            Ok(mut g) => {
                g.push(outcome);
                true
            }
            Err(_) => false,
        }
    }

    pub fn take_pending_tool_media(&self) -> Vec<ToolMediaOutcome> {
        match self.pending_tool_media.lock() {
            Ok(mut g) => std::mem::take(&mut *g),
            Err(_) => Vec::new(),
        }
    }

    pub fn with_sandbox_bwrap(mut self, enabled: bool) -> Self {
        self.sandbox_bwrap = enabled;
        self
    }

    pub fn with_sandbox_net_isolated(mut self, enabled: bool) -> Self {
        self.sandbox_net_isolated = enabled;
        self
    }

    pub fn with_sandbox_windows_job(mut self, enabled: bool) -> Self {
        self.sandbox_windows_job = enabled;
        self
    }

    pub fn with_sandbox_windows_confine(mut self, enabled: bool) -> Self {
        self.sandbox_windows_confine = enabled;
        self
    }

    pub fn with_sandbox_docker(mut self, container: Option<String>) -> Self {
        self.sandbox_docker = container.filter(|s| !s.trim().is_empty());
        self
    }

    pub fn with_sandbox_seatbelt(mut self, profile: Option<String>) -> Self {
        self.sandbox_seatbelt = profile.filter(|s| !s.trim().is_empty());
        self
    }

    pub fn with_sandbox_extra_writable(mut self, paths: Vec<std::path::PathBuf>) -> Self {
        self.sandbox_extra_writable = paths;
        self
    }

    /// 记录执行层的能力声明。**没有这步，策略层只能假定「有隔离」**，
    /// 于是 Windows / 无容器环境下 shell 的工作区边界形同不存在。
    pub fn with_sandbox_capability(
        mut self,
        capability: crate::ports::sandbox::SandboxCapability,
    ) -> Self {
        self.sandbox_capability = capability;
        self
    }

    pub fn with_stream_limits(mut self, limits: StreamLimits) -> Self {
        self.stream_limits = limits;
        self
    }

    pub fn stream_limits(&self) -> StreamLimits {
        self.stream_limits
    }

    /// 为终端流式输出预留字节；超 `[runtime.stream].max_terminal_stream_bytes` 时返回 false。
    pub fn try_reserve_terminal_stream(&self, bytes: usize) -> bool {
        if bytes == 0 {
            return true;
        }
        let max = self.stream_limits.max_terminal_stream_bytes;
        loop {
            let current = self.terminal_stream_bytes.load(Ordering::Relaxed);
            if current >= max {
                return false;
            }
            if current + bytes <= max {
                match self.terminal_stream_bytes.compare_exchange_weak(
                    current,
                    current + bytes,
                    Ordering::Relaxed,
                    Ordering::Relaxed,
                ) {
                    Ok(_) => return true,
                    Err(_) => continue,
                }
            } else {
                return false;
            }
        }
    }

    pub fn reset_terminal_stream_budget(&self) {
        self.terminal_stream_bytes.store(0, Ordering::Relaxed);
    }

    pub fn set_active_tool_call(&self, call_id: Option<&str>) {
        if let Ok(mut g) = self.active_tool_call_id.lock() {
            *g = call_id.map(str::to_string);
        }
    }

    pub fn current_tool_call_id(&self) -> Option<String> {
        self.active_tool_call_id.lock().ok().and_then(|g| g.clone())
    }

    pub fn with_side_events(mut self, tx: mpsc::UnboundedSender<RunSideEvent>) -> Self {
        self.side_events = Some(tx);
        self
    }

    pub fn with_subagent_spawner(mut self, spawner: Arc<dyn SubagentSpawner>) -> Self {
        self.subagent = Some(spawner);
        self
    }

    pub fn with_memory_store(mut self, memory: Arc<dyn MemoryStore>) -> Self {
        self.memory = Some(memory);
        self
    }

    pub fn with_ide_bridge(mut self, url: String) -> Self {
        self.ide_bridge_url = Some(url);
        self
    }

    pub fn with_tool_interrupt(
        mut self,
        rx: tokio::sync::watch::Receiver<Option<ToolInterrupt>>,
    ) -> Self {
        self.tool_interrupt = Some(rx);
        self
    }

    /// 等待针对**当前** tool call 的中断；无通道或无 active call 时永远 pending。
    /// 供长跑工具在 `tokio::select!` 中使用。
    ///
    /// 中断以 `watch` 广播到整个 Run，所以要按 `call_id` 过滤：并行工具调用共享同一通道，
    /// 别人的中断不能让本次调用返回。发送方 drop（Run 结束）后同样退化为 pending —— 此时
    /// 工具已在被 abort 的路径上，返回一个假的中断只会让输出错乱。
    pub async fn wait_tool_interrupt(&self) -> ToolInterruptKind {
        let Some(mut rx) = self.tool_interrupt.clone() else {
            return std::future::pending().await;
        };
        loop {
            // borrow_and_update 同时推进「已见版本」，否则下面的 changed() 会立即返回并空转。
            let latest = rx.borrow_and_update().clone();
            if let Some(interrupt) = latest {
                if self.current_tool_call_id().as_deref() == Some(interrupt.call_id.as_str()) {
                    return interrupt.kind;
                }
            }
            if rx.changed().await.is_err() {
                return std::future::pending().await;
            }
        }
    }

    /// 发送旁路事件。返回 false = 没有接收方（未注入或 Loop 已结束），调用方只记日志。
    pub fn publish(&self, event: RunSideEvent) -> bool {
        match &self.side_events {
            Some(tx) => tx.send(event).is_ok(),
            None => false,
        }
    }

    /// 追加变更；锁中毒时丢弃并记入返回值 false（调用方只能记日志，不能因此让写入失败）。
    pub fn record_changes(&self, items: impl IntoIterator<Item = FileChange>) -> bool {
        match self.changes.lock() {
            Ok(mut g) => {
                g.extend(items);
                true
            }
            Err(_) => false,
        }
    }

    /// 取走并清空已记录的变更。
    pub fn take_changes(&self) -> Vec<FileChange> {
        match self.changes.lock() {
            Ok(mut g) => std::mem::take(&mut *g),
            Err(_) => Vec::new(),
        }
    }
}

tokio::task_local! {
    /// 当前 tool call 所属的 Run。Loop 用 `CURRENT_RUN.scope(ctx, tool_future)` 包住
    /// 每次 `Tool::invoke`；写类工具用 `CURRENT_RUN.try_with(|c| c.clone()).ok()` 读取。
    /// 读不到（单元测试、独立调用）时不做快照、不上报变更，其余行为不变。
    pub static CURRENT_RUN: RunContext;
}

/// 便捷读取当前 Run 上下文；不在 scope 内返回 `None`。
pub fn current_run() -> Option<RunContext> {
    CURRENT_RUN.try_with(|c| c.clone()).ok()
}

/// 桌面驱动底层执行回调：由 `ComputerUseTool` 实现，交给流式桌面执行引擎驱动。
#[async_trait::async_trait]
pub trait DesktopActionSink: Send + Sync {
    /// An explicit, existing tab for the initial focus. Never a cached handle.
    fn existing_tab(&self) -> Option<&str> { None }
    /// Explicit request from the outer agent to resume its last verified target.
    fn resume_session(&self) -> bool { false }

    /// Latest native scene invalidation, scoped to a driver-issued observation token.
    /// Legacy drivers and test sinks continue to use periodic probes.
    fn scene_events(&self) -> Option<tokio::sync::watch::Receiver<u64>> { None }
    /// 调用底层桌面驱动（如 `frame` / `write` / `read` / `list_apps`），返回 JSON data。
    async fn exec(&self, payload: serde_json::Value) -> Result<serde_json::Value, String>;
    /// 向宿主 UI 汇报当前步骤进度。
    fn progress(&self, detail: String, done: u32, total: u32);
}

/// A finished tool call can leave the user's goal unresolved.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopStatus {
    Completed,
    NeedsInput,
    Blocked,
    BudgetExhausted,
    Paused,
    Stopped,
    Failed,
}

#[derive(Debug, Default, serde::Serialize, serde::Deserialize)]
pub struct DesktopSample {
    pub round: u32,
    pub role: String,
    pub model: String,
    pub ttft_ms: Option<u64>,
    /// No usage on cancelled streams. Never turn missing accounting into zero cost.
    #[serde(default,skip_serializing_if = "Option::is_none")]
    pub usage: Option<crate::TokenUsage>,
    pub reasoning_tokens: Option<u32>,
    pub reasoning_seen: bool,
    pub bucket: String,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct DesktopResumeTarget {
    pub app: String,
    pub existing_tab: String,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct DesktopResumeWindow {
    pub app: String,
    pub title: String,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct DesktopOutcome {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_window: Option<DesktopResumeWindow>,
    /// Last observed goal-scoped page, for the model to request again if appropriate.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_target: Option<DesktopResumeTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_action_ack_ms: Option<u64>,
    /// Native timings and bounded error categories, in milliseconds. Never record screen or input contents.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub driver_ms: std::collections::BTreeMap<String, Vec<u64>>,
    #[serde(default)]
    pub extracted: std::collections::BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub samples: Vec<DesktopSample>,
    pub desktop_status: DesktopStatus,
    pub summary: String,
}

impl DesktopOutcome {
    pub fn new(desktop_status: DesktopStatus, summary: impl Into<String>) -> Self {
        Self { desktop_status, resume_window:None, resume_target:None, first_action_ack_ms:None, driver_ms:Default::default(), summary: summary.into(), extracted: Default::default(), samples: Vec::new() }
    }

    pub fn interrupted(message: String) -> Self {
        let status = if message.contains("E_USER_STOPPED") || message.contains("E_TASK_STOPPED") {
            DesktopStatus::Stopped
        } else if ["E_USER_PAUSED", "E_TASK_PAUSED", "user_took_over", "E_HUMAN_TAKEOVER"].iter().any(|s| message.contains(s)) {
            DesktopStatus::Paused
        } else {
            DesktopStatus::Failed
        };
        Self::new(status, message)
    }
}

// Bounded sample stream. A slow consumer cannot accumulate a history of the user's screen.
#[async_trait::async_trait]
pub trait DesktopObserver: Send + Sync {
    async fn observe(
        &self,
        condition: &str,
        frames: tokio::sync::watch::Receiver<Option<(u64, String)>>,
    ) -> Result<String, String>;

    /// 独立轻量流式桌面执行引擎（Freefall 模式）：
    /// 不携带主对话历史，每轮仅传最新 1 帧缩放 JPEG + 紧凑动作日志，
    /// 流式逐行解析模型输出的动作并边吐边执行。
    async fn run_task(
        &self,
        goal: &str,
        app: Option<&str>,
        max_steps: u32,
        sink: &dyn DesktopActionSink,
    ) -> Result<DesktopOutcome, String> {
        let _ = (goal, app, max_steps, sink);
        Err("当前环境未启用流式桌面执行器".into())
    }
}
