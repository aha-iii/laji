//! Fixture 定义：`fixtures/<task-id>/task.toml`（任务）、`check.toml`（断言）、
//! `workspace/`（初始文件）、`replay/<slug>.jsonl`（录制的模型响应）、`expected/`（`file_equals` 参照）。
//!
//! 文件布局是 harness 与 fixture 作者之间的契约；字段语义见各结构体文档与 `eval/README.md`。

use std::path::{Path, PathBuf};

use laji_core::{ApprovalMode, RunBudget};
use serde::{Deserialize, Serialize};

use crate::error::{EvalError, EvalResult};

/// `task.toml` 顶层文件名。
pub const TASK_FILE: &str = "task.toml";
/// `check.toml` 文件名。
pub const CHECK_FILE: &str = "check.toml";
/// 初始工作区目录名。
pub const WORKSPACE_DIR: &str = "workspace";
/// 录制文件目录名。
pub const REPLAY_DIR: &str = "replay";
/// `file_equals.expected_file` 的默认父目录。
pub const EXPECTED_DIR: &str = "expected";

/// 任务类别；报告按此聚合通过率。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Category {
    Bugfix,
    Feature,
    Refactor,
    Explain,
    MultiFile,
    Shell,
}

impl Category {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Bugfix => "bugfix",
            Self::Feature => "feature",
            Self::Refactor => "refactor",
            Self::Explain => "explain",
            Self::MultiFile => "multi_file",
            Self::Shell => "shell",
        }
    }
}

/// `task.toml` 的 `approval_mode`；评测无人在场，`ask` 不可用（审批会等到墙钟超时被拒）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum TaskApprovalMode {
    /// 全部放行（硬 denylist 仍生效）。
    #[default]
    Auto,
    /// 只读工具集；`check.toml` 里 `no_write = true` 时 harness 强制使用。
    ReadOnly,
    /// Plan 模式：harness 在 `AWAITING_APPROVAL` 时自动批准计划，并跟随续接 Run。
    Plan,
}

impl TaskApprovalMode {
    pub fn to_core(self) -> ApprovalMode {
        match self {
            Self::Auto => ApprovalMode::Auto,
            Self::ReadOnly => ApprovalMode::ReadOnly,
            Self::Plan => ApprovalMode::Plan,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::ReadOnly => "read_only",
            Self::Plan => "plan",
        }
    }
}

/// `[budget]`：缺省字段取 `RunBudget::default()`（与 daemon 未指定预算时一致）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct BudgetSpec {
    pub max_tool_calls: Option<u32>,
    pub max_output_tokens: Option<u32>,
    pub max_wall_seconds: Option<u32>,
}

impl BudgetSpec {
    pub fn to_run_budget(&self) -> RunBudget {
        let d = RunBudget::default();
        RunBudget {
            max_tool_calls: self.max_tool_calls.unwrap_or(d.max_tool_calls),
            max_output_tokens: self.max_output_tokens.unwrap_or(d.max_output_tokens),
            max_wall_seconds: self.max_wall_seconds.unwrap_or(d.max_wall_seconds),
            max_turns: 0,
        }
    }
}

/// 可选 `[context]`：覆盖 harness 默认的压缩阈值（评测 context v2 等场景）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct ContextOverride {
    pub compact_at_messages: Option<u32>,
    pub compact_at_tokens: Option<u32>,
    pub compact_keep_recent_turns: Option<u32>,
}

impl ContextOverride {
    pub fn apply(&self, mut base: laji_core::ContextSection) -> laji_core::ContextSection {
        if let Some(v) = self.compact_at_messages {
            base.compact_at_messages = v;
        }
        if let Some(v) = self.compact_at_tokens {
            base.compact_at_tokens = v;
        }
        if let Some(v) = self.compact_keep_recent_turns {
            base.compact_keep_recent_turns = v;
        }
        base
    }
}

/// 默认单任务超时（秒）：覆盖 `RunBudget::default().max_wall_seconds`（600 s）之上再留余量，
/// 保证 Run 自身的墙钟预算先于 harness 超时触发。
pub const DEFAULT_TIMEOUT_S: u64 = 900;

/// `task.toml`。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskSpec {
    /// 必须与目录名一致；报告与 `--filter` 都按它索引。
    pub id: String,
    pub title: String,
    /// 交给 Agent 的 user prompt，原样传入 `StartRunParams.user_prompt`。
    pub prompt: String,
    pub category: Category,
    #[serde(default)]
    pub approval_mode: TaskApprovalMode,
    #[serde(default)]
    pub budget: BudgetSpec,
    /// harness 层超时（秒）：到期强制 `CancelRun`，任务记为失败。缺省 [`DEFAULT_TIMEOUT_S`]。
    #[serde(default = "default_timeout_s")]
    pub timeout_s: u64,
    /// 自由标签；`--filter <tag>` 匹配 id 或任一标签。
    #[serde(default)]
    pub tags: Vec<String>,
    /// `--file` 语义的显式附件（相对 workspace）；注入 L2 上下文。
    #[serde(default)]
    pub attach_files: Vec<String>,
    /// 覆盖默认 `[context]` 压缩阈值；缺省字段保持 daemon 默认。
    #[serde(default)]
    pub context: ContextOverride,
}

fn default_timeout_s() -> u64 {
    DEFAULT_TIMEOUT_S
}

/// `check.toml` 顶层 `expect_status`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ExpectStatus {
    #[default]
    Completed,
    Failed,
    Cancelled,
}

impl ExpectStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

/// `[[file_equals]]`：结果工作区文件与 `expected_file`（相对 fixture 目录）或内联 `content` 逐字节相同。
/// `normalize_newlines = true` 时比较前把 CRLF 折成 LF。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileEqualsCheck {
    pub path: String,
    #[serde(default)]
    pub expected_file: Option<String>,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default = "default_true")]
    pub normalize_newlines: bool,
}

fn default_true() -> bool {
    true
}

/// `[[file_contains]]`：文件包含子串。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileContainsCheck {
    pub path: String,
    pub text: String,
}

/// `[[file_matches_regex]]`：文件匹配正则（Rust `regex` 语法，多行模式由 pattern 自己声明 `(?m)`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileRegexCheck {
    pub path: String,
    pub regex: String,
}

/// `[[file_absent]]`：路径不存在（删除 / 重命名后的旧路径）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileAbsentCheck {
    pub path: String,
}

/// 默认 `command` 超时（秒）。
pub const DEFAULT_COMMAND_TIMEOUT_S: u64 = 180;

/// `[[command]]`：在结果工作区内执行 `sh -c <run>`，退出码 0 通过。
///
/// `requires` 指定必需的可执行文件（按 `PATH` 查找）；缺失时该项记为 skipped 而非失败，
/// 使同一 fixture 集能在没有 node / python 的机器上运行其余断言。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommandCheck {
    pub run: String,
    /// 相对结果工作区；缺省为根。
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default = "default_command_timeout_s")]
    pub timeout_s: u64,
    #[serde(default)]
    pub requires: Option<String>,
}

fn default_command_timeout_s() -> u64 {
    DEFAULT_COMMAND_TIMEOUT_S
}

/// `check.toml`。所有列表为空、标量为默认时等价于「只要求 Run 以 `completed` 结束」。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct CheckSpec {
    pub expect_status: ExpectStatus,
    /// `expect_status = "failed"` 时要求的 `RunError.code`（如 `budget_exceeded`）。
    pub error_code: Option<String>,
    /// 禁止写：harness 以 `ReadOnly` 模式运行，并断言无 `FilesChanged` 事件且工作区内容未变。
    pub no_write: bool,
    /// 工具调用总数上限（含子 agent）。
    pub max_tool_calls: Option<u32>,
    /// 精确的失败工具调用数（`ToolFinished.ok = false`）；用于验证自我纠正路径被记录。
    pub tool_failures: Option<u32>,
    /// 精确的子 agent 数（`SubagentStarted` 事件数）。
    pub subagents: Option<u32>,
    /// 最终 assistant 文本必须包含的每个子串（大小写敏感）。
    pub output_contains: Vec<String>,
    /// 最终 assistant 文本至少包含其中一个子串。
    pub output_contains_any: Vec<String>,
    pub file_equals: Vec<FileEqualsCheck>,
    pub file_contains: Vec<FileContainsCheck>,
    /// 文件存在且**不**包含子串（重构后旧名称必须消失）。
    pub file_not_contains: Vec<FileContainsCheck>,
    pub file_matches_regex: Vec<FileRegexCheck>,
    pub file_absent: Vec<FileAbsentCheck>,
    pub command: Vec<CommandCheck>,
}

/// 已加载的 fixture：任务 + 断言 + 目录位置。
#[derive(Debug, Clone)]
pub struct Fixture {
    pub dir: PathBuf,
    pub task: TaskSpec,
    pub check: CheckSpec,
}

impl Fixture {
    pub fn workspace_dir(&self) -> PathBuf {
        self.dir.join(WORKSPACE_DIR)
    }

    pub fn replay_path(&self, slug: &str) -> PathBuf {
        self.dir.join(REPLAY_DIR).join(format!("{slug}.jsonl"))
    }

    /// `check.toml` 里 `no_write` 优先于 `task.toml` 的 `approval_mode`。
    pub fn effective_approval_mode(&self) -> ApprovalMode {
        if self.check.no_write {
            ApprovalMode::ReadOnly
        } else {
            self.task.approval_mode.to_core()
        }
    }

    /// `--filter` 语义：与 id 相等或命中任一标签。
    pub fn matches_filter(&self, filter: &str) -> bool {
        self.task.id == filter || self.task.tags.iter().any(|t| t == filter)
    }

    pub fn load(dir: &Path) -> EvalResult<Self> {
        let task_path = dir.join(TASK_FILE);
        let task_text = std::fs::read_to_string(&task_path).map_err(|e| EvalError::Io {
            path: task_path.clone(),
            source: e,
        })?;
        let task: TaskSpec = toml::from_str(&task_text).map_err(|e| EvalError::Fixture {
            path: task_path.clone(),
            reason: e.to_string(),
        })?;
        let dir_name = dir
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        if task.id != dir_name {
            return Err(EvalError::Fixture {
                path: task_path,
                reason: format!(
                    "id `{}` does not match directory name `{dir_name}`",
                    task.id
                ),
            });
        }
        if task.prompt.trim().is_empty() {
            return Err(EvalError::Fixture {
                path: task_path,
                reason: "prompt must not be empty".into(),
            });
        }
        let check_path = dir.join(CHECK_FILE);
        let check: CheckSpec = if check_path.is_file() {
            let text = std::fs::read_to_string(&check_path).map_err(|e| EvalError::Io {
                path: check_path.clone(),
                source: e,
            })?;
            toml::from_str(&text).map_err(|e| EvalError::Fixture {
                path: check_path.clone(),
                reason: e.to_string(),
            })?
        } else {
            CheckSpec::default()
        };
        for fe in &check.file_equals {
            if fe.expected_file.is_none() && fe.content.is_none() {
                return Err(EvalError::Fixture {
                    path: check_path.clone(),
                    reason: format!(
                        "file_equals `{}` needs either expected_file or content",
                        fe.path
                    ),
                });
            }
        }
        for fr in &check.file_matches_regex {
            regex::Regex::new(&fr.regex).map_err(|e| EvalError::Fixture {
                path: check_path.clone(),
                reason: format!("file_matches_regex `{}`: {e}", fr.path),
            })?;
        }
        let ws = dir.join(WORKSPACE_DIR);
        if !ws.is_dir() {
            return Err(EvalError::Fixture {
                path: ws,
                reason: "workspace/ directory missing".into(),
            });
        }
        Ok(Self {
            dir: dir.to_path_buf(),
            task,
            check,
        })
    }
}

/// 加载 `fixtures_dir` 下所有含 `task.toml` 的子目录，按 id 排序。任一 fixture 非法即整体失败：
/// 评测集的定义错误应当在跑任何任务之前暴露。
pub fn load_fixtures(fixtures_dir: &Path) -> EvalResult<Vec<Fixture>> {
    let rd = std::fs::read_dir(fixtures_dir).map_err(|e| EvalError::Io {
        path: fixtures_dir.to_path_buf(),
        source: e,
    })?;
    let mut out = Vec::new();
    for entry in rd {
        let entry = entry.map_err(|e| EvalError::Io {
            path: fixtures_dir.to_path_buf(),
            source: e,
        })?;
        let path = entry.path();
        if path.is_dir() && path.join(TASK_FILE).is_file() {
            out.push(Fixture::load(&path)?);
        }
    }
    out.sort_by(|a, b| a.task.id.cmp(&b.task.id));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_fixture(root: &Path, id: &str, task: &str, check: Option<&str>) -> PathBuf {
        let dir = root.join(id);
        std::fs::create_dir_all(dir.join("workspace")).unwrap();
        std::fs::write(dir.join(TASK_FILE), task).unwrap();
        if let Some(c) = check {
            std::fs::write(dir.join(CHECK_FILE), c).unwrap();
        }
        dir
    }

    #[test]
    fn loads_task_and_check_with_defaults() {
        let tmp = tempfile::tempdir().unwrap();
        write_fixture(
            tmp.path(),
            "t1",
            "id = \"t1\"\ntitle = \"x\"\nprompt = \"do it\"\ncategory = \"bugfix\"\n",
            Some("output_contains = [\"ok\"]\n[[command]]\nrun = \"true\"\n"),
        );
        let fx = load_fixtures(tmp.path()).unwrap();
        assert_eq!(fx.len(), 1);
        let f = &fx[0];
        assert_eq!(f.task.timeout_s, DEFAULT_TIMEOUT_S);
        assert_eq!(f.task.approval_mode, TaskApprovalMode::Auto);
        assert_eq!(f.effective_approval_mode(), ApprovalMode::Auto);
        assert_eq!(f.check.command[0].timeout_s, DEFAULT_COMMAND_TIMEOUT_S);
        assert_eq!(f.check.expect_status, ExpectStatus::Completed);
        assert!(f.matches_filter("t1"));
        assert!(!f.matches_filter("nope"));
    }

    #[test]
    fn no_write_forces_read_only_mode() {
        let tmp = tempfile::tempdir().unwrap();
        write_fixture(
            tmp.path(),
            "t2",
            "id = \"t2\"\ntitle = \"x\"\nprompt = \"explain\"\ncategory = \"explain\"\napproval_mode = \"plan\"\ntags = [\"explain\"]\n",
            Some("no_write = true\n"),
        );
        let f = &load_fixtures(tmp.path()).unwrap()[0];
        assert_eq!(f.effective_approval_mode(), ApprovalMode::ReadOnly);
        assert!(f.matches_filter("explain"));
    }

    #[test]
    fn rejects_id_mismatch_and_bad_regex() {
        let tmp = tempfile::tempdir().unwrap();
        write_fixture(
            tmp.path(),
            "dir",
            "id = \"other\"\ntitle = \"x\"\nprompt = \"p\"\ncategory = \"shell\"\n",
            None,
        );
        let err = load_fixtures(tmp.path()).unwrap_err().to_string();
        assert!(err.contains("does not match directory name"), "{err}");

        let tmp = tempfile::tempdir().unwrap();
        write_fixture(
            tmp.path(),
            "r",
            "id = \"r\"\ntitle = \"x\"\nprompt = \"p\"\ncategory = \"shell\"\n",
            Some("[[file_matches_regex]]\npath = \"a\"\nregex = \"(\"\n"),
        );
        let err = load_fixtures(tmp.path()).unwrap_err().to_string();
        assert!(err.contains("file_matches_regex"), "{err}");
    }
}
