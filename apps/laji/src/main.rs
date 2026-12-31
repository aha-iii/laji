//! # laji（CLI）
//!
//! 薄客户端：仅依赖 [`laji-protocol`] 与 `core` 的配置/路径/端点函数，
//! 通过端点文件发现 daemon（Unix socket / 回环 TCP + token / 命名管道，见 `client`）。
//! **禁止** 在此 crate 引入 runtime/tools/store。
//!
//! 命令一览：
//!
//! | 命令 | 说明 |
//! |------|------|
//! | `run "<prompt>"` | 单次任务；`--file` / `--selection path:a-b` 注入上下文、`--yes` 自动放行、`--plan` 先出计划再执行、`--read-only` 只读、`--follow-subagents` 同步订阅子 Run、`--continue <run_id>` 续接 |
//! | `chat [--code]` | 多轮 REPL，每轮自动以上一轮为父 Run |
//! | `acp` | ACP v1 标准输入输出端点，供 T3 Code 等客户端启动 |
//! | `approve <run_id> <call_id> [--deny] [--plan-file <path>]` | 在另一个终端处理待审批的工具调用 / 计划 |
//! | `runs list [--all] / show` | 历史 Run（`--all` 含子 agent Run） |
//! | `memory status/list/replay/forget/…` | mens0/legacy 记忆 + `memory-ops` 审计回放 |
//! | `checkpoints list <run_id>` / `checkpoints restore <checkpoint_id>` | 查看 / 回滚 Run 的文件改动 |
//! | `daemon start/stop/status` | 管理 daemon |

mod acp;
mod client;
mod commands;
mod in_process;
mod login;
mod render;
mod stream;

use clap::{Args, Parser, Subcommand};
use tracing_subscriber::EnvFilter;

#[derive(Parser)]
#[command(
    name = "laji",
    about = "Laji CLI — in-process Host or `laji serve`",
    version
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

/// `run` 与 `chat` 共用的选项。
#[derive(Args, Clone, Default)]
pub struct RunOpts {
    /// 工作区根目录；默认当前目录
    #[arg(long)]
    pub workspace: Option<String>,
    /// `openai_compatible` | `anthropic`；默认取 `config.toml [model]`
    #[arg(long)]
    pub provider: Option<String>,
    /// 模型 ID，如 `gpt-4o-mini`
    #[arg(long)]
    pub model: Option<String>,
    /// 自动放行写 / 执行类工具（硬 deny 列表仍然生效）
    #[arg(long, short = 'y', default_value_t = false)]
    pub yes: bool,
    /// Plan 模式：先用只读工具调查并给出 `## Plan`，终端询问 y / n / e 后再以默认审批模式执行
    #[arg(long, default_value_t = false, conflicts_with_all = ["yes", "read_only"])]
    pub plan: bool,
    /// 只读模式：只暴露只读工具，不改任何文件、不执行命令，也不产生计划
    #[arg(long, default_value_t = false, conflicts_with = "yes")]
    pub read_only: bool,
    /// Debug 模式：只读与 run_terminal 自动放行，写文件需审批
    #[arg(long, default_value_t = false, conflicts_with_all = ["yes", "read_only", "plan", "chat"])]
    pub debug: bool,
    /// 使用 Chat 模式。可调用仓库工具，读写和执行受审批设置约束，MCP 默认关闭
    #[arg(long, default_value_t = false, conflicts_with_all = ["yes", "read_only", "plan", "debug"])]
    pub chat: bool,
    /// 收到 SubagentStarted 时同时订阅子 Run 的事件流（缩进打到 stderr；子 Run 的审批也在此终端处理）
    #[arg(long, default_value_t = false)]
    pub follow_subagents: bool,
    /// 打印工具输出（默认只打印工具名与耗时）
    #[arg(long, short = 'v', default_value_t = false)]
    pub verbose: bool,
    /// 使用外部 `laji serve`（默认进程内 Host；等价 `LAJI_USE_DAEMON=1`）
    #[arg(long, default_value_t = false)]
    pub daemon: bool,
    /// 外部 daemon 未运行时自动拉起（仅 `--daemon` 时有意义；已弃用，请用 `laji daemon start`）
    #[arg(long, default_value_t = false)]
    pub spawn_daemon: bool,
}

#[derive(Subcommand)]
enum Commands {
    /// 为本机模型授权，密钥由系统凭据库保护
    Login {
        /// 模型配置名。省略时使用 Laji Auto 当前路由
        #[arg(long)]
        profile: Option<String>,
        /// 从标准输入读取密钥，适合自动化。交互终端默认隐藏输入
        #[arg(long)]
        key_stdin: bool,
    },
    /// 清除对应模型的 CLI 授权，保留桌面端的凭据
    Logout {
        #[arg(long)]
        profile: Option<String>,
    },
    #[command(hide = true)]
    SyncDesktopKeys,
    /// Daemon 健康检查
    Ping {
        #[arg(long, default_value_t = false)]
        spawn_daemon: bool,
    },
    /// 启动一次 Agent Run 并流式输出
    Run {
        prompt: String,
        /// 显式纳入上下文的文件（可重复）
        #[arg(long)]
        file: Vec<String>,
        /// Vision 图片附件（Codex 式 `--image`；可重复）
        #[arg(long)]
        image: Vec<String>,
        /// 注入一段选区 `path:start-end`（1-based，含两端；`path:line` 为单行；可重复）；
        /// 内容由 daemon 从工作区文件按行读取
        #[arg(long, value_name = "PATH:START-END")]
        selection: Vec<String>,
        /// 以指定 Run 的对话为上下文继续
        #[arg(
            long = "continue",
            value_name = "RUN_ID",
            conflicts_with = "continue_last"
        )]
        continue_run: Option<String>,
        /// 以当前工作区最近一次已完成的 Run 为上下文继续
        #[arg(long, default_value_t = false)]
        continue_last: bool,
        #[command(flatten)]
        opts: RunOpts,
    },
    /// 多轮交互式会话（/new 开新会话，/last 显示当前父 Run，/exit 退出）
    Chat {
        /// 使用 Code 模式（默认使用 Chat 模式，两者都受审批设置约束）
        #[arg(long, conflicts_with = "chat")]
        code: bool,
        #[command(flatten)]
        opts: RunOpts,
    },
    /// 在标准输入输出上提供 Agent Client Protocol v1
    Acp,
    /// 处理某个 Run 的待审批工具调用（Plan 模式的计划审批 call_id 为 `plan`）
    Approve {
        run_id: String,
        call_id: String,
        /// 拒绝而不是放行
        #[arg(long, default_value_t = false)]
        deny: bool,
        /// 以该文件内容作为修改后的计划提交（仅 call_id = plan）
        #[arg(long, value_name = "PATH", conflicts_with = "deny")]
        plan_file: Option<String>,
    },
    /// 查看 / 编辑 / 清空项目记忆（`<workspace>/.laji/memory.md`）或全局记忆（`--global`）
    #[command(subcommand)]
    Memory(commands::MemoryCmd),
    /// 列出 daemon 当前注册的工具（builtin + MCP）与 MCP server 状态
    Tools,
    /// 查询历史 Run
    #[command(subcommand)]
    Runs(commands::RunsCmd),
    /// 查看 / 回滚某个 Run 改动的文件（checkpoint）
    #[command(subcommand)]
    Checkpoints(commands::CheckpointsCmd),
    /// 代码索引：查看状态 / 重建（已下线，恒返回未启用；仓库检索请用 grep）
    #[command(subcommand)]
    Index(commands::IndexCmd),
    /// 模型用量与成本统计（G-05 token metering）
    #[command(subcommand)]
    Usage(commands::UsageCmd),
    /// 管理后台引擎（`start` = 拉起 `laji serve`；无独立 lajid）
    #[command(subcommand)]
    Daemon(commands::DaemonCmd),
    /// 前台托管引擎（无头 / CI；进程内 laji-host）
    Serve,
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| "warn".into()))
        .with_writer(std::io::stderr)
        .init();

    let result = match Cli::parse().command {
        Commands::Login {profile, key_stdin} => login::run(profile.as_deref(), key_stdin),
        Commands::Logout {profile} => login::logout(profile.as_deref()),
        Commands::SyncDesktopKeys => laji_model::desktop_keys::sync(std::io::stdin().lock()).map_err(Into::into),
        Commands::Ping { spawn_daemon } => commands::ping(spawn_daemon).await,
        Commands::Run {
            prompt,
            file,
            image,
            selection,
            continue_run,
            continue_last,
            opts,
        } => {
            commands::run(
                prompt,
                file,
                image,
                selection,
                continue_run,
                continue_last,
                opts,
            )
            .await
        }
        Commands::Chat { code, opts } => commands::chat(opts, code).await,
        Commands::Acp => acp::serve().await,
        Commands::Approve {
            run_id,
            call_id,
            deny,
            plan_file,
        } => commands::approve(run_id, call_id, !deny, plan_file).await,
        Commands::Memory(cmd) => commands::memory(cmd).await,
        Commands::Tools => commands::tools().await,
        Commands::Runs(cmd) => commands::runs(cmd).await,
        Commands::Checkpoints(cmd) => commands::checkpoints(cmd).await,
        Commands::Index(cmd) => commands::index(cmd).await,
        Commands::Usage(cmd) => commands::usage(cmd).await,
        Commands::Daemon(cmd) => commands::daemon(cmd).await,
        Commands::Serve => commands::serve().await,
    };
    if let Err(e) = result {
        eprintln!("error: {}", render::describe_error(e.as_ref()));
        std::process::exit(1);
    }
}
