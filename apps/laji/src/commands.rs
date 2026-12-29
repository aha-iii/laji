//! CLI 子命令实现。所有命令只做「组装请求 → 调 RPC → 渲染输出」，
//! 不含 Agent 业务逻辑（那些在 daemon 侧）。

use laji_core::{load_config_file, validate_workspace_root};
use laji_protocol::v1::{
    ApprovalMode, ApproveToolRequest, ContextHints, CreateRunRequest, GetRunRequest,
    ListCheckpointsRequest, ListRunsRequest, ListToolsRequest, MediaAttachment, ModelSpec,
    PingRequest, RestoreCheckpointRequest, RestoreFileStatus, RunBudget, RunKind, RunMode,
    RunStatus, Selection, ShutdownRequest, ToolSurface,
};
use laji_protocol::AgentSessionClient;

use crate::client::{daemon_client, default_workspace, ensure_daemon, session_client, RpcChannel};
use crate::render::{
    approval_mode_name, describe_error, model_label, run_kind_name, status_name, truncate,
};
use crate::stream::{follow_run, read_line, StreamOptions};
use crate::RunOpts;

type CliResult = Result<(), Box<dyn std::error::Error>>;

pub async fn ping(spawn: bool) -> CliResult {
    ensure_daemon(spawn)?;
    let mut client = daemon_client().await?;
    let resp = client.ping(PingRequest {}).await?.into_inner();
    println!(
        "laji {} uptime={}ms endpoint={}",
        resp.version, resp.uptime_ms, resp.socket_path
    );
    Ok(())
}

/// `run` / `chat` 共享的已解析上下文。
pub(crate) struct Session {
    pub(crate) client: AgentSessionClient<RpcChannel>,
    workspace: String,
    pub(crate) model: ModelSpec,
    pub(crate) approval_mode: ApprovalMode,
    tool_surface: ToolSurface,
    stream_opts: StreamOptions,
}

impl Session {
    pub(crate) async fn open(
        opts: &RunOpts,
        chat_surface: bool,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        if opts.daemon {
            crate::in_process::set_prefer_external_daemon(true);
        }
        ensure_daemon(opts.spawn_daemon)?;
        let ws = opts
            .workspace
            .clone()
            .unwrap_or_else(|| default_workspace().to_string_lossy().to_string());
        validate_workspace_root(&ws)?;

        // 未显式 `--provider` / `--model` 时传空 ModelSpec，由 daemon `ModelRouter` 解析。
        let file_cfg = load_config_file()?;
        let model = if opts.provider.is_some() || opts.model.is_some() {
            ModelSpec {
                provider: opts.provider.clone().unwrap_or_default(),
                model_id: opts.model.clone().unwrap_or_default(),
                base_url: if opts.provider.is_some() || opts.model.is_some() {
                    file_cfg.model.base_url
                } else {
                    String::new()
                },
                profile: String::new(),
                // CLI 暂不暴露思考档位 / 上下文窗口；显式 provider/model 直连时同样可加。
                reasoning_budget_tokens: 0,
                max_context_tokens: 0,
            }
        } else {
            ModelSpec::default()
        };
        // 未显式指定时传 Unspecified，由 daemon 用 `[permissions].mode` 决定。
        let approval_mode = if opts.yes {
            ApprovalMode::Auto
        } else if opts.plan {
            ApprovalMode::Plan
        } else if opts.read_only {
            ApprovalMode::ReadOnly
        } else if opts.debug {
            ApprovalMode::Debug
        } else {
            ApprovalMode::Unspecified
        };
        let tool_surface = if chat_surface || opts.chat {
            ToolSurface::Chat
        } else {
            ToolSurface::Code
        };
        Ok(Self {
            client: session_client().await?,
            workspace: ws,
            model,
            approval_mode,
            tool_surface,
            stream_opts: StreamOptions {
                verbose: opts.verbose,
                follow_subagents: opts.follow_subagents,
                depth: 0,
            },
        })
    }

    /// 订阅 `run_id` 直到终态；Plan 批准后继续订阅 daemon 创建的续接 Run（可链式多次）。
    /// 返回最后一个被订阅的 Run 及其结果。
    async fn follow_chain(
        &mut self,
        run_id: &str,
    ) -> Result<(String, crate::stream::StreamOutcome), Box<dyn std::error::Error>> {
        let mut current = run_id.to_string();
        loop {
            let outcome = follow_run(&mut self.client, &current, &self.stream_opts).await?;
            match outcome.continuation_run_id.clone() {
                Some(next) if outcome.status == RunStatus::Completed => {
                    eprintln!("[run {next}] {}", mode_label(ApprovalMode::Unspecified));
                    current = next;
                }
                _ => return Ok((current, outcome)),
            }
        }
    }

    pub(crate) async fn create(
        &mut self,
        prompt: String,
        files: Vec<String>,
        images: Vec<String>,
        selections: Vec<Selection>,
        parent_run_id: Option<String>,
    ) -> Result<String, tonic::Status> {
        let create = self
            .client
            .create_run(CreateRunRequest {
                workspace_root: self.workspace.clone(),
                user_prompt: prompt,
                mode: RunMode::Agent as i32,
                hints: Some(ContextHints {
                    open_files: vec![],
                    explicit_paths: files,
                    media: images
                        .into_iter()
                        .map(|path| MediaAttachment {
                            path,
                            placement: String::new(),
                            mime_type: String::new(),
                            source: "cli".into(),
                        })
                        .collect(),
                    selections,
                    diagnostics: vec![],
                    terminals: vec![],
                    ide_bridge_url: String::new(),
                    // CLI 没有 UI 语言设置；留空让 daemon 按 user_prompt 推断回复语言。
                    ui_locale: String::new(),
                }),
                // 0 值交由服务端 `normalize_budget` 填默认，CLI 不重复维护默认表。
                budget: Some(RunBudget::default()),
                model: Some(self.model.clone()),
                parent_run_id: parent_run_id.unwrap_or_default(),
                approval_mode: self.approval_mode as i32,
                preset: String::new(),
                mcp_servers: vec![],
                tool_surface: self.tool_surface as i32,
                // 空 = 使用 experts-registry 当前激活专家；CLI 无 Hub 选择入口。
                expert: String::new(),
                // CLI 无桌面定时任务；空 = 普通 Run。
                schedule_job_id: String::new(),
                // 0 = 未指定；daemon 解析为工作区沙箱。
                sandbox_policy: 0,
                // 0 = INHERIT：跟随 config.toml [memory]；CLI 没有记忆 chip。
                memory_policy: 0,
                // CLI 无排队 UI；并发满时 daemon 自动入队，终态自动放行。
                start_held: false,
                reject_when_no_slot: false,
                // CLI 没有分叉入口；空 = 普通新会话。
                fork_from_run_id: String::new(),
            })
            .await?
            .into_inner();
        Ok(create.run_id)
    }

    /// 当前工作区最近一次已终结的 Run。
    async fn last_run_in_workspace(
        &mut self,
    ) -> Result<Option<String>, Box<dyn std::error::Error>> {
        let resp = self
            .client
            .list_runs(ListRunsRequest {
                limit: 50,
                include_subagents: false,
                // CLI 保留 run 条数语义：它要的是「最近一条已终结的 run」，与侧栏的会话分页无关。
                by_session: false,
            })
            .await?
            .into_inner();
        Ok(resp
            .runs
            .into_iter()
            .find(|r| {
                r.workspace_root == self.workspace
                    && matches!(
                        RunStatus::try_from(r.status).unwrap_or(RunStatus::Unspecified),
                        RunStatus::Completed | RunStatus::Failed | RunStatus::Cancelled
                    )
            })
            .map(|r| r.run_id))
    }
}

/// `--selection path:start-end` → `Selection`（text 留空，由 daemon 按行读取）。
/// 只做语法校验；路径是否在工作区内、行号是否越界由 daemon 判定并在 prompt 中标注。
pub fn parse_selection_spec(spec: &str) -> Result<Selection, String> {
    let (path, range) = spec
        .rsplit_once(':')
        .ok_or_else(|| format!("{spec:?}: expected PATH:START-END"))?;
    if path.is_empty() {
        return Err(format!("{spec:?}: path is empty"));
    }
    let (start, end) = match range.split_once('-') {
        Some((a, b)) => (a, b),
        None => (range, range),
    };
    let parse = |s: &str| {
        s.parse::<u32>()
            .ok()
            .filter(|n| *n >= 1)
            .ok_or_else(|| format!("{spec:?}: line numbers must be integers >= 1"))
    };
    let (start_line, end_line) = (parse(start)?, parse(end)?);
    if end_line < start_line {
        return Err(format!("{spec:?}: end line is before start line"));
    }
    Ok(Selection {
        path: path.to_string(),
        start_line,
        end_line,
        text: String::new(),
    })
}

pub async fn run(
    prompt: String,
    files: Vec<String>,
    images: Vec<String>,
    selection_specs: Vec<String>,
    continue_run: Option<String>,
    continue_last: bool,
    opts: RunOpts,
) -> CliResult {
    let selections = selection_specs
        .iter()
        .map(|s| parse_selection_spec(s))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("--selection {e}"))?;
    let mut s = Session::open(&opts, false).await?;
    let parent = if continue_last {
        let p = s.last_run_in_workspace().await?;
        if p.is_none() {
            eprintln!("note: no previous run in this workspace; starting a new conversation");
        }
        p
    } else {
        continue_run
    };
    // 父 Run 由 daemon 校验（存在、已终结、同 workspace）；校验通过后再打印横幅，
    // 避免失败路径先输出「continuing」再报错造成误导。
    let run_id = s
        .create(prompt, files, images, selections, parent.clone())
        .await?;
    if let Some(p) = &parent {
        eprintln!("[continuing from {p}]");
    }
    eprintln!("[run {run_id}] {}", mode_label(s.approval_mode));

    let (last_run, outcome) = s.follow_chain(&run_id).await?;

    // 退出码对脚本/CI 有意义：非 Completed 一律非零。
    match outcome.status {
        RunStatus::Completed => Ok(()),
        other => Err(format!(
            "run {last_run} ended with status {}{}",
            status_name(other),
            outcome
                .error
                .map(|(c, m)| format!(" ({c}: {m})"))
                .unwrap_or_default()
        )
        .into()),
    }
}

pub async fn chat(opts: RunOpts, code: bool) -> CliResult {
    let mut s = Session::open(&opts, !code).await?;
    let surface = if code { "code" } else { "chat" };
    eprintln!(
        "laji chat — workspace {}  model {}/{}  {}  surface={surface}",
        s.workspace,
        s.model.provider,
        s.model.model_id,
        mode_label(s.approval_mode)
    );
    eprintln!("commands: /new (fresh conversation)  /last (show run id)  /exit");

    let mut parent: Option<String> = None;
    loop {
        eprint!("\n> ");
        let Some(line) = read_line().await else {
            eprintln!();
            return Ok(());
        };
        let line = line.trim();
        match line {
            "" => continue,
            "/exit" | "/quit" | "/q" => return Ok(()),
            "/new" => {
                parent = None;
                eprintln!("(new conversation)");
                continue;
            }
            "/last" => {
                eprintln!("{}", parent.as_deref().unwrap_or("(none)"));
                continue;
            }
            _ if line.starts_with('/') => {
                eprintln!("unknown command {line}");
                continue;
            }
            _ => {}
        }

        let run_id = match s
            .create(line.to_string(), vec![], vec![], vec![], parent.clone())
            .await
        {
            Ok(id) => id,
            Err(e) => {
                eprintln!("error: {}", describe_error(&e));
                continue;
            }
        };
        match s.follow_chain(&run_id).await {
            Ok((last_run, outcome)) => {
                if outcome.status != RunStatus::Completed {
                    eprintln!("[run {last_run} {}]", status_name(outcome.status));
                }
                // 失败的轮次也保留为父 Run：其 user 消息与部分输出仍是对话的一部分。
                // Plan 批准后以执行计划的续接 Run 为父，而不是计划 Run。
                parent = Some(last_run);
            }
            Err(e) => eprintln!("error: {}", describe_error(e.as_ref())),
        }
    }
}

pub async fn approve(
    run_id: String,
    call_id: String,
    approved: bool,
    plan_file: Option<String>,
) -> CliResult {
    ensure_daemon(false)?;
    // `--plan-file`：把文件内容作为修改后的计划提交（仅对 call_id = plan 有意义，daemon 会校验）。
    let edited_plan = match plan_file {
        Some(p) if approved => {
            std::fs::read_to_string(&p).map_err(|e| format!("cannot read --plan-file {p}: {e}"))?
        }
        Some(_) => return Err("--plan-file cannot be combined with --deny".into()),
        None => String::new(),
    };
    let mut session = session_client().await?;
    let resp = session
        .approve_tool(ApproveToolRequest {
            run_id: run_id.clone(),
            call_id: call_id.clone(),
            approved,
            edited_plan,
            edited_arguments_json: String::new(),
            question_answer: String::new(),
            question_skipped: false,
        })
        .await?
        .into_inner();
    println!(
        "{} call {call_id} on run {run_id}; run status now {}",
        if approved { "approved" } else { "denied" },
        status_name(RunStatus::try_from(resp.status).unwrap_or(RunStatus::Unspecified))
    );
    Ok(())
}

#[derive(clap::Subcommand)]
pub enum MemoryCmd {
    /// 当前 memory backend、mens0.db 与审计日志目录
    Status,
    /// 按 session 根 Run id 回放 memory-ops + 模型 JSONL + mens0 episodes
    Replay {
        /// Session 根 run id（与 model-interactions 文件名一致）
        session_root: String,
        #[arg(long)]
        run_id: Option<String>,
    },
    /// 列出结构化记忆条目（mens0 或 legacy，与 daemon 配置一致）
    List {
        #[arg(long)]
        workspace: Option<String>,
        #[arg(long, default_value_t = false)]
        global: bool,
    },
    /// 列出挂起待裁决的候选事实（冲突仲裁判不了的那些）
    Defers {
        #[arg(long)]
        workspace: Option<String>,
    },
    /// 裁决一条挂起项：默认采纳候选（取代相似旧条目）；`--dismiss` 维持旧条目
    Resolve {
        id: String,
        #[arg(long, default_value_t = false)]
        dismiss: bool,
        #[arg(long)]
        workspace: Option<String>,
    },
    /// 按 id 撤销记忆条目（软删除）
    Forget {
        id: String,
        #[arg(long)]
        workspace: Option<String>,
    },
    /// 更正记忆：新条目 supersede 旧 id
    Correct {
        id: String,
        note: String,
        #[arg(long)]
        workspace: Option<String>,
    },
    /// 打印记忆 markdown 视图（默认工作区 `.laji/memory.md`；`--global` 为跨项目记忆）
    Show {
        #[arg(long)]
        workspace: Option<String>,
        #[arg(long, default_value_t = false)]
        global: bool,
    },
    /// 用 `$VISUAL` / `$EDITOR` 编辑记忆文件（不存在则创建）
    Edit {
        #[arg(long)]
        workspace: Option<String>,
        #[arg(long, default_value_t = false)]
        global: bool,
    },
    /// 删除记忆文件
    Clear {
        #[arg(long)]
        workspace: Option<String>,
        #[arg(long, default_value_t = false)]
        global: bool,
        /// 跳过确认（stdin 非终端时必须）
        #[arg(long, short = 'y', default_value_t = false)]
        yes: bool,
    },
    /// 清理存量噪声记忆（默认 dry-run，只打印清单；`--apply` 才真正撤销）
    ///
    /// 分类与理由见 `laji_memory::cleanup`：只有运行噪声与被更新摘要取代的条目
    /// 才是默认必删项；用户确认 / 工具来源 / 内容完整的会话摘要默认保留。
    Prune {
        #[arg(long)]
        workspace: Option<String>,
        #[arg(long, default_value_t = false)]
        global: bool,
        /// 直接给定 store 内的 workspace 键（维护用：跳过路径规范化）
        #[arg(long, value_name = "KEY")]
        workspace_id: Option<String>,
        /// 真正执行撤销（默认只打印清单）
        #[arg(long, default_value_t = false)]
        apply: bool,
        /// 连「内容完整」的会话摘要一起撤销
        #[arg(long, default_value_t = false)]
        all_digest: bool,
        /// 真实执行时必须显式给出（防止误清）
        #[arg(long, short = 'y', default_value_t = false)]
        yes: bool,
    },
    /// 用户画像：把项目里「用户确认过的跨项目偏好」升格到全局记忆（默认 dry-run）
    ///
    /// 判定与理由见 `laji_memory::profile`；与运行时自动归纳（`[memory].profile_enabled`）
    /// 共用同一套规则。
    Profile {
        #[arg(long)]
        workspace: Option<String>,
        /// 真正写入全局记忆（默认只打印清单）
        #[arg(long, default_value_t = false)]
        apply: bool,
        /// 真实执行时必须显式给出
        #[arg(long, short = 'y', default_value_t = false)]
        yes: bool,
    },
}

/// 记忆：结构化条目经 mens0 / legacy（list/forget/correct）；markdown 视图经本地文件（show/edit/clear）。
/// 记忆子命令入口。
///
/// 为什么要换线程：mens0 的嵌入式引擎内部持有阻塞 HTTP 客户端（自带自己的 tokio runtime）。
/// 在 async 上下文（`#[tokio::main]`）里创建并释放它，drop 时会命中
/// `Cannot drop a runtime in a context where blocking is not allowed` 直接 panic——
/// 实测 `laji memory list` / `prune` / `forget` 全线崩溃（先把整个子命令挪到一个
/// 没有 runtime 上下文的普通线程上执行，行为不变）。
pub async fn memory(cmd: MemoryCmd) -> CliResult {
    std::thread::scope(|scope| {
        match scope
            .spawn(|| memory_sync(cmd).map_err(|e| e.to_string()))
            .join()
        {
            Ok(Ok(())) => Ok(()),
            Ok(Err(msg)) => Err(msg.into()),
            Err(payload) => std::panic::resume_unwind(payload),
        }
    })
}

/// 同步读一行。
///
/// memory 子命令整条跑在**没有 tokio runtime 上下文**的线程上（见 `memory` 的文档），
/// 因此这里用阻塞版读 stdin，不能用 async 版 `read_line`。
fn read_line_blocking() -> std::io::Result<String> {
    let mut buf = String::new();
    std::io::stdin().read_line(&mut buf)?;
    Ok(buf)
}

fn memory_sync(cmd: MemoryCmd) -> CliResult {
    use laji_core::memory::{clear_memory, global_memory_path, project_memory_path, read_memory};
    use laji_core::{
        load_config_file, memory_ops_dir, memory_ops_path, mens0_db_path, model_interactions_dir,
        read_memory_ops_session, session_memory_ops_basename, state_db_path, MemoryBackend,
        MemorySource, MemoryStore, MemoryWriteOutcome, MemoryWriteRequest, SessionStore,
        GLOBAL_WORKSPACE_ID,
    };
    use laji_host::open_memory_store;
    use laji_memory::MemoryPolicy;
    use laji_mens0::list_episodes_for_session;
    use laji_store::SqliteStore;
    // 端口位于 `laji_core::ports::memory`；crate 根未重导出这两个 DTO。
    use laji_core::ports::memory::DeferDecision;
    use std::sync::Arc;

    // 与 Run 管线同域：`validate_workspace_root` 已 canonicalize，再叠一次 `Path::canonicalize()`
    // 会在 Windows 重新引入 `\\?\` 前缀，查到的是另一套条目。
    fn workspace_id(
        workspace: Option<String>,
        global: bool,
    ) -> Result<String, Box<dyn std::error::Error>> {
        if global {
            return Ok(GLOBAL_WORKSPACE_ID.to_string());
        }
        let ws = workspace.unwrap_or_else(|| default_workspace().to_string_lossy().to_string());
        let ws = validate_workspace_root(&ws)?;
        Ok(laji_core::workspace::workspace_key(&ws))
    }

    fn open_memory_store_cli() -> Result<Arc<dyn MemoryStore>, Box<dyn std::error::Error>> {
        let path = state_db_path();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let sqlite = Arc::new(SqliteStore::open(&path)?);
        SessionStore::migrate(&*sqlite)?;
        let cfg = load_config_file().unwrap_or_default();
        let policy = MemoryPolicy::from_section(&cfg.memory);
        Ok(open_memory_store(&cfg.memory, &policy, sqlite)?)
    }

    fn mens0_db_path_resolved() -> std::path::PathBuf {
        let cfg = load_config_file().unwrap_or_default();
        if cfg.memory.mens0_db_path.trim().is_empty() {
            mens0_db_path()
        } else {
            std::path::PathBuf::from(cfg.memory.mens0_db_path.trim())
        }
    }

    fn target(
        workspace: Option<String>,
        global: bool,
    ) -> Result<std::path::PathBuf, Box<dyn std::error::Error>> {
        if global {
            return Ok(global_memory_path());
        }
        let ws = workspace.unwrap_or_else(|| default_workspace().to_string_lossy().to_string());
        let ws = validate_workspace_root(&ws)?;
        Ok(project_memory_path(&ws))
    }

    match cmd {
        MemoryCmd::Status => {
            let cfg = load_config_file().unwrap_or_default();
            let backend = match cfg.memory.backend {
                MemoryBackend::Mens0Embedded => "mens0_embedded",
                MemoryBackend::Legacy => "legacy",
            };
            println!("memory.backend = {backend}");
            println!("memory.mens0_db = {}", mens0_db_path_resolved().display());
            println!("memory.ops_dir = {}", memory_ops_dir().display());
            println!("memory.ops_log = {}", cfg.daemon.memory_ops_log_enabled());
            println!(
                "daemon.model_interaction_log = {}",
                cfg.daemon.model_interaction_log_enabled()
            );
            println!("state.db = {}", state_db_path().display());
        }
        MemoryCmd::Replay {
            session_root,
            run_id,
        } => {
            let session = session_root.trim();
            if session.is_empty() {
                return Err("session_root required".into());
            }
            let ops_path = memory_ops_path(session);
            println!("=== memory replay: session {session} ===\n");
            println!("memory-ops: {}", ops_path.display());
            match read_memory_ops_session(session) {
                Ok(rows) => {
                    let filtered: Vec<_> = if let Some(rid) = run_id.as_deref() {
                        rows.iter().filter(|r| r.run_id == rid).collect()
                    } else {
                        rows.iter().collect()
                    };
                    if filtered.is_empty() {
                        println!(
                            "  (no memory-ops lines yet; run a chat with memory_ops_log enabled)"
                        );
                    } else {
                        for r in filtered {
                            println!(
                                "  [{:>5}] ts={} kind={} run={} backend={}",
                                r.seq, r.ts_ms, r.kind, r.run_id, r.backend
                            );
                            println!("         {}", r.detail);
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    println!("  (file missing)");
                }
                Err(e) => return Err(e.into()),
            }
            let mi_path = model_interactions_dir().join(session_memory_ops_basename(session));
            println!("\nmodel-interactions: {}", mi_path.display());
            if mi_path.exists() {
                let text = std::fs::read_to_string(&mi_path)?;
                let mut n = 0u32;
                for line in text.lines() {
                    if line.trim().is_empty() {
                        continue;
                    }
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
                        let rid = v.get("run_id").and_then(|x| x.as_str()).unwrap_or("");
                        if run_id.as_deref().is_some_and(|f| f != rid) {
                            continue;
                        }
                        n += 1;
                        let seq = v.get("seq").and_then(|x| x.as_u64()).unwrap_or(0);
                        println!("  model call seq={seq} run={rid}");
                    }
                }
                if n == 0 {
                    println!("  (no matching model-interaction lines)");
                }
            } else {
                println!("  (file missing; enable [daemon] model_interaction_log)");
            }
            let cfg = load_config_file().unwrap_or_default();
            if cfg.memory.backend == MemoryBackend::Mens0Embedded {
                let db = mens0_db_path_resolved();
                println!(
                    "\nmens0 episodes (session_root={session}): db={}",
                    db.display()
                );
                match list_episodes_for_session(&db, session) {
                    Ok(eps) if eps.is_empty() => {
                        println!("  (no episodes committed for this session)")
                    }
                    Ok(eps) => {
                        for e in eps {
                            println!(
                                "  episode {} @ {} title={:?}",
                                e.id, e.created_at_ms, e.title
                            );
                            if !e.outcome_excerpt.is_empty() {
                                println!("    excerpt: {}", e.outcome_excerpt);
                            }
                        }
                    }
                    Err(e) => println!("  (read failed: {e})"),
                }
            }
            println!("\nTip: Session Inspector UI merges model-interactions; memory-ops explains mens0 recall/inject/commit.");
        }
        MemoryCmd::List { workspace, global } => {
            let memory = open_memory_store_cli()?;
            let ws_id = workspace_id(workspace, global)?;
            let entries = if global {
                memory.list_active(&ws_id)?
            } else {
                memory.list_for_workspace(&ws_id)?
            };
            if entries.is_empty() {
                println!("no active memory for {ws_id}");
            } else {
                println!("{:<36} {:<16} CONF  CONTENT", "ID", "SOURCE");
                for e in entries {
                    if e.revoked {
                        continue;
                    }
                    println!(
                        "{:<36} {:<16} {:.2}  {}",
                        e.id,
                        e.source.as_str(),
                        e.confidence,
                        e.content
                    );
                }
            }
        }
        MemoryCmd::Prune {
            workspace,
            global,
            workspace_id: raw_workspace_id,
            apply,
            all_digest,
            yes,
        } => {
            use laji_memory::{plan_cleanup, CleanupVerdict};

            let memory = open_memory_store_cli()?;
            // `--workspace-id` 是维护逃生口：路径规范化的键是**平台局部的**
            // （Windows `D:\...` vs WSL `/mnt/d/...`），跨平台清理必须能直接指定键。
            let ws_id = match raw_workspace_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(raw) => raw.to_string(),
                None => workspace_id(workspace.clone(), global)?,
            };
            let entries: Vec<_> = memory
                .list_active(&ws_id)?
                .into_iter()
                .filter(|e| !e.revoked)
                .collect();
            let plan = plan_cleanup(&entries);
            let revoke_ids = plan.revoke_ids(all_digest);

            println!("workspace: {ws_id}");
            println!("active entries: {}", entries.len());
            for (verdict, count) in plan.counts() {
                println!("  {:<18} {count}", verdict.as_str());
            }
            println!();
            for item in &plan.items {
                if item.verdict == CleanupVerdict::Keep {
                    continue;
                }
                let chars: Vec<char> = item.entry.content.chars().take(120).collect();
                let truncated = item.entry.content.chars().count() > chars.len();
                println!(
                    "[{}] id={} source={} conf={:.2}\n    reason: {}\n    {}{}",
                    item.verdict.as_str(),
                    item.entry.id,
                    item.entry.source.as_str(),
                    item.entry.confidence,
                    item.reason,
                    chars.into_iter().collect::<String>(),
                    if truncated { "…" } else { "" },
                );
            }
            println!();

            if !apply {
                println!(
                    "dry-run：未改动数据库。将撤销 {} 条；确认后加 --apply --yes 执行。",
                    revoke_ids.len()
                );
                return Ok(());
            }
            if !yes {
                return Err(
                    "拒绝在未确认的情况下删除：先看 dry-run 清单，再逐步 --apply --yes".into(),
                );
            }

            let mut revoked = 0usize;
            let mut failed: Vec<String> = Vec::new();
            for id in &revoke_ids {
                match memory.revoke(id) {
                    Ok(true) => revoked += 1,
                    Ok(false) => failed.push(format!("{id}: not found")),
                    Err(e) => failed.push(format!("{id}: {e}")),
                }
            }
            // 刷新人读视图（单向导出，内容以库为准）。全局记忆没有项目视图，跳过。
            if !global {
                if let Ok(path) = target(workspace, false) {
                    let _ = memory.export_markdown(&ws_id, &path);
                }
            }
            println!("revoked {revoked}/{}", revoke_ids.len());
            if !failed.is_empty() {
                for f in &failed {
                    println!("  failed: {f}");
                }
                return Err(format!("{} entries failed to revoke", failed.len()).into());
            }
        }
        MemoryCmd::Profile {
            workspace,
            apply,
            yes,
        } => {
            use laji_memory::{plan_profile, ProfileVerdict};

            let memory = open_memory_store_cli()?;
            let cfg = load_config_file().unwrap_or_default();
            let limit = cfg.memory.profile_max_entries.max(1) as usize;
            let ws_id = workspace_id(workspace, false)?;
            let entries = memory.list_active(&ws_id)?;
            let plan = plan_profile(&entries, limit);
            let (promote_count, kept_count) = plan.counts();

            println!("project namespace: {ws_id}");
            println!("global namespace:  {GLOBAL_WORKSPACE_ID}  (limit {limit})");
            println!("promote: {promote_count}  kept: {kept_count}");
            println!();
            for item in &plan.items {
                if item.verdict != ProfileVerdict::Promote {
                    continue;
                }
                println!(
                    "[promote] id={} source={}\n    reason: {}\n    {}",
                    item.entry.id,
                    item.entry.source.as_str(),
                    item.reason,
                    item.entry.content
                );
            }
            println!();

            if !apply {
                println!("dry-run：未写入全局记忆。确认后加 --apply --yes 执行。");
                return Ok(());
            }
            if !yes {
                return Err(
                    "拒绝在未确认的情况下写全局记忆：先看 dry-run 清单，再逐步 --apply --yes"
                        .into(),
                );
            }
            let mut written = 0usize;
            for item in plan
                .items
                .iter()
                .filter(|i| i.verdict == ProfileVerdict::Promote)
            {
                let req = MemoryWriteRequest {
                    workspace_id: GLOBAL_WORKSPACE_ID.to_string(),
                    content: item.entry.content.clone(),
                    source: MemorySource::UserConfirmed,
                    confidence: Some(1.0),
                    tool_name: Some("cli:memory profile".into()),
                    tool_call_id: None,
                    user_confirmed_inferred: true,
                };
                match memory.write(&req)? {
                    MemoryWriteOutcome::Appended { .. } => written += 1,
                    MemoryWriteOutcome::Duplicate { .. } => {}
                    MemoryWriteOutcome::Rejected { reason } => return Err(reason.into()),
                    MemoryWriteOutcome::Conflict {
                        existing_id,
                        reason,
                    } => return Err(format!("conflict {existing_id}: {reason}").into()),
                    MemoryWriteOutcome::Deferred { reason } => return Err(reason.into()),
                }
            }
            println!("promoted {written} entries to {GLOBAL_WORKSPACE_ID}");
        }
        MemoryCmd::Forget { id, workspace } => {
            let memory = open_memory_store_cli()?;
            if memory.revoke(&id)? {
                if let Some(ws) = workspace {
                    let ws_path = validate_workspace_root(&ws)?;
                    let ws_id = workspace_id(Some(ws), false)?;
                    let _ = memory.export_markdown(&ws_id, &project_memory_path(&ws_path));
                }
                println!("forgot memory id={id}");
            } else {
                return Err(format!("memory id not found: {id}").into());
            }
        }
        MemoryCmd::Correct {
            id,
            note,
            workspace,
        } => {
            let memory = open_memory_store_cli()?;
            let ws = workspace.unwrap_or_else(|| default_workspace().to_string_lossy().to_string());
            let ws_path = validate_workspace_root(&ws)?;
            let ws_id = laji_core::workspace::workspace_key(&ws_path);
            let req = MemoryWriteRequest {
                workspace_id: ws_id.clone(),
                content: note,
                source: MemorySource::UserConfirmed,
                confidence: Some(1.0),
                tool_name: Some("cli:memory correct".into()),
                tool_call_id: None,
                user_confirmed_inferred: true,
            };
            match memory.supersede(&id, &req)? {
                MemoryWriteOutcome::Appended { id: new_id } => {
                    let _ = memory.export_markdown(&ws_id, &project_memory_path(&ws_path));
                    println!("corrected memory (new id={new_id})");
                }
                MemoryWriteOutcome::Duplicate { existing_id } => {
                    return Err(format!("duplicate content: {existing_id}").into());
                }
                MemoryWriteOutcome::Rejected { reason } => return Err(reason.into()),
                MemoryWriteOutcome::Conflict {
                    existing_id,
                    reason,
                } => return Err(format!("conflict {existing_id}: {reason}").into()),
                MemoryWriteOutcome::Deferred { reason } => return Err(reason.into()),
            }
        }
        MemoryCmd::Defers { workspace } => {
            let ws_id = workspace_id(workspace, false)?;
            let memory = open_memory_store_cli()?;
            let items = memory.list_deferred(&ws_id)?;
            if items.is_empty() {
                println!("no deferred candidates (workspace {ws_id})");
            }
            for d in items {
                // 一条挂起项按「候选 / 冲突 / 理由 / 时间」四行输出：裁决时这四样都要看。
                println!("{}", d.id);
                println!("    candidate: {}", d.candidate_content);
                println!(
                    "    conflicts: {}",
                    d.conflicts_with_id.as_deref().unwrap_or("(unresolved)")
                );
                println!("    reason:    {}", d.reason);
                println!("    created:   {}", d.created_at_ms);
            }
        }
        MemoryCmd::Resolve {
            id,
            dismiss,
            workspace,
        } => {
            let ws_id = workspace_id(workspace, false)?;
            let memory = open_memory_store_cli()?;
            let decision = if dismiss {
                DeferDecision::Dismiss
            } else {
                DeferDecision::Accept
            };
            if !memory.resolve_deferred(&id, decision)? {
                // 不存在 / 已裁决都走这里：给可操作的提示，而不是静默成功。
                return Err(format!(
                    "deferred candidate not found or already resolved: {id} (workspace {ws_id})"
                )
                .into());
            }
            match decision {
                DeferDecision::Accept => {
                    println!("accepted candidate into memory (id={id})")
                }
                DeferDecision::Dismiss => {
                    println!("dismissed candidate, existing entry kept (id={id})")
                }
            }
            // 导出视图（`.laji/memory.md`）由下一次 Run 启动或 daemon RPC 刷新，这里不手写文件。
        }
        MemoryCmd::Show { workspace, global } => {
            let path = target(workspace, global)?;
            match read_memory(&path)? {
                Some(text) => {
                    println!("# {}", path.display());
                    print!("{text}");
                    if !text.ends_with('\n') {
                        println!();
                    }
                }
                None => println!(
                    "no {} memory yet ({}); the agent adds entries with builtin:remember, or run `laji memory edit{}`",
                    if global { "global" } else { "project" },
                    path.display(),
                    if global { " --global" } else { "" }
                ),
            }
        }
        MemoryCmd::Edit { workspace, global } => {
            let path = target(workspace, global)?;
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            if !path.exists() {
                std::fs::write(&path, "")?;
            }
            let editor = std::env::var("VISUAL")
                .or_else(|_| std::env::var("EDITOR"))
                .unwrap_or_else(|_| {
                    if cfg!(windows) {
                        "notepad".to_string()
                    } else {
                        "vi".to_string()
                    }
                });
            let mut parts = editor.split_whitespace();
            let program = parts.next().unwrap_or("vi").to_string();
            let status = std::process::Command::new(program)
                .args(parts)
                .arg(&path)
                .status()?;
            if !status.success() {
                return Err(format!("editor exited with {status}").into());
            }
            println!("saved {}", path.display());
        }
        MemoryCmd::Clear {
            workspace,
            global,
            yes,
        } => {
            let path = target(workspace, global)?;
            if !yes {
                use std::io::IsTerminal;
                if !std::io::stdin().is_terminal() {
                    return Err("stdin is not a terminal; pass --yes to confirm".into());
                }
                eprint!("delete {}? [y/N] ", path.display());
                let answer = read_line_blocking().unwrap_or_default();
                if !matches!(answer.trim().to_ascii_lowercase().as_str(), "y" | "yes") {
                    println!("aborted");
                    return Ok(());
                }
            }
            clear_memory(&path)?;
            println!("cleared {}", path.display());
        }
    }
    Ok(())
}

pub async fn tools() -> CliResult {
    use laji_protocol::v1::ToolKind;
    ensure_daemon(false)?;
    let mut client = daemon_client().await?;
    let resp = client
        .list_tools(ListToolsRequest {
            workspace_root: String::new(),
        })
        .await?
        .into_inner();

    println!("{:<40} {:<10} DESCRIPTION", "TOOL", "KIND");
    for t in &resp.tools {
        let kind = match ToolKind::try_from(t.kind).unwrap_or(ToolKind::Unspecified) {
            ToolKind::ReadOnly => "read_only",
            ToolKind::Write => "write",
            ToolKind::Execute => "execute",
            ToolKind::Unspecified => "?",
        };
        println!(
            "{:<40} {:<10} {}",
            truncate(&t.name, 40),
            kind,
            truncate(&t.description, 70)
        );
    }
    if !resp.mcp_servers.is_empty() {
        println!();
        println!(
            "{:<20} {:<10} {:<8} REMOTE",
            "MCP SERVER", "STATUS", "TOOLS"
        );
        for s in &resp.mcp_servers {
            if s.error.is_empty() {
                println!(
                    "{:<20} {:<10} {:<8} {} {}",
                    s.name, "online", s.tool_count, s.remote_name, s.remote_version
                );
            } else {
                println!(
                    "{:<20} {:<10} {:<8} {}",
                    s.name,
                    "failed",
                    0,
                    truncate(&s.error, 80)
                );
            }
        }
    }
    Ok(())
}

#[derive(clap::Subcommand)]
pub enum UsageCmd {
    /// 按 UTC 日 / 模型 / Run 聚合用量
    Show {
        /// 工作区根目录；默认全部 workspace
        #[arg(long)]
        workspace: Option<String>,
        /// 起始时间（Unix ms）；0 = 不限
        #[arg(long, default_value_t = 0)]
        since_ms: i64,
        /// 结束时间（Unix ms）；0 = 不限
        #[arg(long, default_value_t = 0)]
        until_ms: i64,
        /// day | model | run
        #[arg(long, default_value = "day")]
        group_by: String,
    },
}

pub async fn usage(cmd: UsageCmd) -> CliResult {
    use laji_protocol::v1::{GetUsageRequest, UsageGroupBy, UsageRow};

    ensure_daemon(false)?;
    let mut client = crate::client::session_client().await?;

    let UsageCmd::Show {
        workspace,
        since_ms,
        until_ms,
        group_by,
    } = cmd;

    let group_by = match group_by.as_str() {
        "day" => UsageGroupBy::Day as i32,
        "model" => UsageGroupBy::Model as i32,
        "run" => UsageGroupBy::Run as i32,
        other => {
            return Err(format!("unknown group_by {other:?}; use day, model, or run").into());
        }
    };

    let workspace_root = workspace.unwrap_or_default();
    if !workspace_root.is_empty() {
        validate_workspace_root(&workspace_root)?;
    }

    let resp = client
        .get_usage(GetUsageRequest {
            workspace_root,
            since_ms,
            until_ms,
            group_by,
        })
        .await?
        .into_inner();

    fn print_row(label: &str, r: &UsageRow) {
        let cost = r.cost_usd_micros as f64 / 1_000_000.0;
        let model = if r.model_id.is_empty() {
            "-".to_string()
        } else {
            format!("{}/{}", r.provider, r.model_id)
        };
        let key = if !label.is_empty() {
            label.to_string()
        } else if r.key.is_empty() {
            "-".to_string()
        } else {
            r.key.clone()
        };
        println!(
            "{key:<12} {:<14} {model:<24} in={:<8} out={:<8} calls={:<5} runs={:<4} ${cost:.4}",
            if r.profile.is_empty() {
                "-"
            } else {
                &r.profile
            },
            r.input_tokens,
            r.output_tokens,
            r.calls,
            r.runs,
        );
    }

    if resp.rows.is_empty() {
        println!("no usage recorded");
        return Ok(());
    }

    println!(
        "{:<12} {:<14} {:<24} {:<8} {:<8} {:<5} {:<4} COST",
        "KEY", "PROFILE", "MODEL", "IN", "OUT", "CALLS", "RUNS"
    );
    for row in &resp.rows {
        print_row("", row);
    }
    if let Some(t) = resp.totals {
        print_row("TOTAL", &t);
    }
    Ok(())
}

#[derive(clap::Subcommand)]
pub enum IndexCmd {
    /// 显示 workspace 的索引状态（文件 / 块 / 符号数、是否在建、是否截断）
    Status {
        /// 工作区根目录；默认当前目录
        #[arg(long)]
        workspace: Option<String>,
    },
    /// 清空并同步重建索引
    Rebuild {
        /// 工作区根目录；默认当前目录
        #[arg(long)]
        workspace: Option<String>,
    },
}

pub async fn index(cmd: IndexCmd) -> CliResult {
    use laji_protocol::v1::{IndexStatusRequest, IndexStatusResponse, RebuildIndexRequest};
    ensure_daemon(false)?;
    let mut client = daemon_client().await?;

    fn resolve_ws(ws: Option<String>) -> Result<String, Box<dyn std::error::Error>> {
        let ws = ws.unwrap_or_else(|| default_workspace().to_string_lossy().to_string());
        validate_workspace_root(&ws)?;
        Ok(ws)
    }

    fn print_status(s: &IndexStatusResponse) {
        println!("workspace:   {}", s.workspace_root);
        if !s.enabled {
            println!("index:       disabled ([index].enabled = false or index db unavailable)");
            return;
        }
        let state = match (s.indexing, s.indexed) {
            (true, _) => format!("indexing ({}/{} files)", s.progress_done, s.progress_total),
            (false, true) => "ready".to_string(),
            (false, false) => {
                "not indexed (first run or `index rebuild` will build it)".to_string()
            }
        };
        println!("state:       {state}");
        println!("files:       {}", s.file_count);
        println!("chunks:      {}", s.chunk_count);
        println!("symbols:     {}", s.symbol_count);
        if s.embedding_count > 0 {
            println!("embeddings:  {}", s.embedding_count);
        }
        if s.last_indexed_ms > 0 {
            println!(
                "last_index:  {} ms ago, took {} ms",
                now_ms().saturating_sub(s.last_indexed_ms),
                s.last_duration_ms
            );
        }
        if s.truncated {
            println!("warning:     file limit reached ([index].max_files); index is incomplete");
        }
    }

    match cmd {
        IndexCmd::Status { workspace } => {
            let ws = resolve_ws(workspace)?;
            let resp = client
                .index_status(IndexStatusRequest { workspace_root: ws })
                .await?
                .into_inner();
            print_status(&resp);
        }
        IndexCmd::Rebuild { workspace } => {
            let ws = resolve_ws(workspace)?;
            eprintln!("rebuilding index for {ws} ...");
            let resp = client
                .rebuild_index(RebuildIndexRequest { workspace_root: ws })
                .await?
                .into_inner();
            println!(
                "rebuilt: {} files indexed, {} skipped, {} ms",
                resp.files_indexed, resp.files_skipped, resp.duration_ms
            );
            if let Some(s) = &resp.status {
                print_status(s);
            }
        }
    }
    Ok(())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn mode_label(mode: ApprovalMode) -> &'static str {
    match mode {
        ApprovalMode::Auto => "auto-approve",
        ApprovalMode::ReadOnly => "read-only",
        ApprovalMode::Plan => "plan (read-only until the plan is approved)",
        ApprovalMode::Debug => "debug (read + terminal auto; writes need approval)",
        ApprovalMode::Ask => "ask before write/execute",
        ApprovalMode::Unspecified => "approval mode from daemon config",
    }
}

#[derive(clap::Subcommand)]
pub enum RunsCmd {
    /// 列出最近的 Run（按创建时间降序；默认不含子 agent Run）
    List {
        #[arg(long, default_value_t = 20)]
        limit: u32,
        /// 连同子 agent 创建的 Run 一起列出
        #[arg(long, default_value_t = false)]
        all: bool,
    },
    /// 显示单个 Run 详情
    Show { run_id: String },
}

/// `runs list` 的 MODEL 列宽（`provider/model_id`，如 `openai_compatible/gpt-4o-mini`）；更长的截断。
const MODEL_COL: usize = 36;

pub async fn runs(cmd: RunsCmd) -> CliResult {
    ensure_daemon(false)?;
    let mut session = session_client().await?;
    match cmd {
        RunsCmd::List { limit, all } => {
            let resp = session
                .list_runs(ListRunsRequest {
                    limit,
                    include_subagents: all,
                    by_session: false,
                })
                .await?
                .into_inner();
            if resp.runs.is_empty() {
                println!("no runs");
                return Ok(());
            }
            println!(
                "{:<36}  {:<10}  {:<13}  {:<8}  {:<9}  {:<8}  {:<MODEL_COL$}  PROMPT",
                "RUN_ID", "STATUS", "CREATED_MS", "PARENT", "MODE", "KIND", "MODEL"
            );
            for r in resp.runs {
                let st = RunStatus::try_from(r.status).unwrap_or(RunStatus::Unspecified);
                let parent = if r.parent_run_id.is_empty() {
                    "-".to_string()
                } else {
                    r.parent_run_id.chars().take(8).collect()
                };
                let mode =
                    ApprovalMode::try_from(r.approval_mode).unwrap_or(ApprovalMode::Unspecified);
                let kind = RunKind::try_from(r.kind).unwrap_or(RunKind::Root);
                println!(
                    "{:<36}  {:<10}  {:<13}  {:<8}  {:<9}  {:<8}  {:<MODEL_COL$}  {}",
                    r.run_id,
                    status_name(st),
                    r.created_at_ms,
                    parent,
                    approval_mode_name(mode),
                    run_kind_name(kind),
                    truncate(&model_label(r.model.as_ref()), MODEL_COL),
                    truncate(&r.user_prompt, 50)
                );
            }
        }
        RunsCmd::Show { run_id } => {
            let resp = session
                .get_run(GetRunRequest { run_id })
                .await?
                .into_inner();
            let Some(r) = resp.run else {
                return Err("run not found".into());
            };
            let st = RunStatus::try_from(r.status).unwrap_or(RunStatus::Unspecified);
            let mode = ApprovalMode::try_from(r.approval_mode).unwrap_or(ApprovalMode::Unspecified);
            println!("run_id:     {}", r.run_id);
            println!("status:     {}", status_name(st));
            println!("mode:       {}", approval_mode_name(mode));
            println!(
                "kind:       {}",
                run_kind_name(RunKind::try_from(r.kind).unwrap_or(RunKind::Root))
            );
            println!("model:      {}", model_label(r.model.as_ref()));
            println!("workspace:  {}", r.workspace_root);
            if !r.parent_run_id.is_empty() {
                println!("parent:     {}", r.parent_run_id);
            }
            println!("created_ms: {}", r.created_at_ms);
            println!("updated_ms: {}", r.updated_at_ms);
            println!("prompt:     {}", r.user_prompt);
        }
    }
    Ok(())
}

#[derive(clap::Subcommand)]
pub enum CheckpointsCmd {
    /// 列出某个 Run 的 checkpoint（Run 开始时的快照 + 每次 restore 前的 undo 快照）
    List { run_id: String },
    /// 把工作区文件恢复到 checkpoint 记录的状态；恢复前会再建一个 undo checkpoint
    Restore {
        checkpoint_id: String,
        /// 跳过确认（stdin 非终端时必须）
        #[arg(long, short = 'y', default_value_t = false)]
        yes: bool,
    },
}

pub async fn checkpoints(cmd: CheckpointsCmd) -> CliResult {
    ensure_daemon(false)?;
    let mut session = session_client().await?;
    match cmd {
        CheckpointsCmd::List { run_id } => {
            let resp = session
                .list_checkpoints(ListCheckpointsRequest { run_id })
                .await?
                .into_inner();
            if resp.checkpoints.is_empty() {
                println!("no checkpoints");
                return Ok(());
            }
            println!(
                "{:<36}  {:<13}  {:<5}  LABEL",
                "CHECKPOINT_ID", "CREATED_MS", "FILES"
            );
            for c in resp.checkpoints {
                println!(
                    "{:<36}  {:<13}  {:<5}  {}",
                    c.checkpoint_id,
                    c.created_at_ms,
                    c.file_count,
                    truncate(&c.label, 60)
                );
            }
        }
        CheckpointsCmd::Restore { checkpoint_id, yes } => {
            if !yes {
                use std::io::IsTerminal;
                if !std::io::stdin().is_terminal() {
                    return Err(
                        "restore rewrites workspace files; stdin is not a terminal, pass --yes to confirm"
                            .into(),
                    );
                }
                eprint!(
                    "restore checkpoint {checkpoint_id}? Files changed by that run will be reverted (an undo checkpoint is created first). [y/N] "
                );
                let answer = read_line().await.unwrap_or_default();
                if !matches!(answer.trim().to_ascii_lowercase().as_str(), "y" | "yes") {
                    println!("aborted");
                    return Ok(());
                }
            }
            let resp = session
                .restore_checkpoint(RestoreCheckpointRequest { checkpoint_id })
                .await?
                .into_inner();
            let mut failed = 0;
            for f in &resp.files {
                let status =
                    RestoreFileStatus::try_from(f.status).unwrap_or(RestoreFileStatus::Unspecified);
                let (mark, word) = match status {
                    RestoreFileStatus::Restored => ("✓", "restored"),
                    RestoreFileStatus::Deleted => ("✓", "deleted "),
                    RestoreFileStatus::Skipped => ("-", "skipped "),
                    RestoreFileStatus::Failed => {
                        failed += 1;
                        ("✗", "FAILED  ")
                    }
                    RestoreFileStatus::Unspecified => ("?", "unknown "),
                };
                if f.detail.is_empty() {
                    println!("  {mark} {word} {}", f.path);
                } else {
                    println!("  {mark} {word} {}  ({})", f.path, f.detail);
                }
            }
            println!(
                "restored {} file(s); undo with: laji checkpoints restore {}",
                resp.files.len() - failed,
                resp.undo_checkpoint_id
            );
            if failed > 0 {
                return Err(format!("{failed} file(s) could not be restored").into());
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::parse_selection_spec;

    #[test]
    fn selection_spec_parses_ranges_and_single_lines() {
        let s = parse_selection_spec("src/lib.rs:10-20").unwrap();
        assert_eq!(
            (s.path.as_str(), s.start_line, s.end_line),
            ("src/lib.rs", 10, 20)
        );
        assert!(s.text.is_empty());
        let one = parse_selection_spec("a/b:c.rs:7").unwrap();
        assert_eq!(
            (one.path.as_str(), one.start_line, one.end_line),
            ("a/b:c.rs", 7, 7)
        );
    }

    #[test]
    fn selection_spec_rejects_malformed_input() {
        for bad in [
            "lib.rs",
            ":3-4",
            "lib.rs:0-4",
            "lib.rs:5-2",
            "lib.rs:x-4",
            "lib.rs:3-",
        ] {
            assert!(parse_selection_spec(bad).is_err(), "{bad}");
        }
    }
}

#[derive(clap::Subcommand)]
pub enum DaemonCmd {
    /// 后台启动引擎（`laji serve`；已运行则不重复启动）
    Start,
    /// 通过 Shutdown RPC 优雅停止；端点文件残留但进程已死时直接清理
    Stop,
    /// 显示引擎在线状态、传输类型与地址
    Status,
}

/// `daemon stop` 后等待 daemon 自行删除端点文件的上限；超时说明进程卡在退出路径。
const STOP_WAIT: std::time::Duration = std::time::Duration::from_secs(5);
const STOP_POLL: std::time::Duration = std::time::Duration::from_millis(100);
/// 连接 / Shutdown RPC 上限；避免 build-win 等脚本在 stale 端点上永久阻塞。
const DAEMON_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(4);
const DAEMON_SHUTDOWN_RPC_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(4);

pub async fn serve() -> CliResult {
    laji_core::win_process::disable_efficiency_throttling();
    eprintln!("laji serve — in-process host (Ctrl+C to stop)");
    laji_host::serve_standalone()
        .await
        .map_err(|e| -> Box<dyn std::error::Error> { e.to_string().into() })
}

pub async fn daemon(cmd: DaemonCmd) -> CliResult {
    use crate::client::{discover, remove_stale};
    use laji_core::transport::pid_alive;
    use laji_core::{endpoint_file_path, pid_path};
    match cmd {
        DaemonCmd::Start => {
            use crate::client::PROBE_TIMEOUT;

            // 「已运行」必须用**真实存活探测**判定，不能用 `daemon_client().await.is_ok()`：
            // tonic 的 `Channel` 是懒连接，构造成功只代表端点文件里有个地址，不代表连得上。
            // 历史 bug（2026-10-04 实锤）：端点文件残留 + 进程已死时，这条捷径直接打印
            // `daemon already running` 并返回 0 —— Desktop 端每次重拉都"成功"，实际没有任何
            // 引擎在跑，于是无限重拉风暴（`laji daemon start` 永远不会走到下面的 stale 清理）。
            let already_running = matches!(
                discover(),
                Ok(Some(found)) if found.endpoint.probe(PROBE_TIMEOUT)
            );
            // 统一交给 `ensure_external_daemon`：探测 → 清理 stale 端点 → 拉起 → 轮询探测。
            ensure_daemon(true)?;
            if already_running {
                println!("daemon already running");
            } else if let Ok(Some(found)) = discover() {
                println!("daemon started ({})", found.endpoint.display());
            } else {
                println!("daemon started");
            }
            Ok(())
        }
        DaemonCmd::Stop => {
            let found = match discover() {
                Ok(Some(f)) => f,
                Ok(None) => {
                    println!("daemon not running");
                    return Ok(());
                }
                Err(_) => {
                    // 端点文件损坏：没有可连接的地址，只能清理。
                    let _ = laji_core::remove_endpoint_file(&endpoint_file_path());
                    let _ = std::fs::remove_file(pid_path());
                    println!("endpoint file was malformed; removed it");
                    return Ok(());
                }
            };
            match tokio::time::timeout(DAEMON_CONNECT_TIMEOUT, daemon_client()).await {
                Ok(Ok(mut client)) => {
                    let shutdown = client.shutdown(ShutdownRequest {});
                    let resp =
                        match tokio::time::timeout(DAEMON_SHUTDOWN_RPC_TIMEOUT, shutdown).await {
                            Ok(Ok(r)) => r.into_inner(),
                            Ok(Err(e)) => return Err(e.into()),
                            Err(_) => {
                                eprintln!(
                                "warning: shutdown RPC timed out after {}s; endpoint may be stale",
                                DAEMON_SHUTDOWN_RPC_TIMEOUT.as_secs()
                            );
                                remove_stale(&found)?;
                                let _ = std::fs::remove_file(pid_path());
                                println!("daemon was not reachable; removed stale endpoint/pid");
                                return Ok(());
                            }
                        };
                    if resp.active_runs > 0 {
                        eprintln!(
                            "warning: {} run(s) still in progress; they will be marked failed on next start",
                            resp.active_runs
                        );
                    }
                    // daemon 退出时自行删端点文件；这里等待以便返回后状态一致。
                    let deadline = std::time::Instant::now() + STOP_WAIT;
                    while std::time::Instant::now() < deadline {
                        if !endpoint_file_path().exists() && !found.endpoint.probe(STOP_POLL) {
                            println!("daemon stopped");
                            return Ok(());
                        }
                        tokio::time::sleep(STOP_POLL).await;
                    }
                    Err(format!(
                        "daemon acknowledged shutdown but endpoint still present after {}s",
                        STOP_WAIT.as_secs()
                    )
                    .into())
                }
                Ok(Err(_)) | Err(_) => {
                    // 进程已死但文件残留：清理后视为已停止。
                    remove_stale(&found)?;
                    let _ = std::fs::remove_file(pid_path());
                    println!("daemon was not reachable; removed stale endpoint/pid");
                    Ok(())
                }
            }
        }
        DaemonCmd::Status => {
            let found = match discover() {
                Ok(Some(f)) => f,
                Ok(None) => {
                    println!("daemon not running");
                    return Ok(());
                }
                Err(e) => {
                    println!("daemon endpoint file unreadable: {e}");
                    return Ok(());
                }
            };
            println!("transport:  {}", found.endpoint.kind());
            println!("endpoint:   {}", found.endpoint.display());
            println!(
                "auth:       {}",
                if found.endpoint.token().is_some() {
                    "bearer token (from endpoint file)"
                } else {
                    "filesystem ACL"
                }
            );
            if let Some(f) = &found.file {
                println!(
                    "pid:        {} ({})",
                    f.pid,
                    if pid_alive(f.pid) {
                        "alive"
                    } else {
                        "not running"
                    }
                );
                println!("started_ms: {}", f.started_at_ms);
            } else {
                println!("source:     legacy daemon.sock (no endpoint file)");
            }
            match ping(false).await {
                Ok(()) => Ok(()),
                Err(e) => {
                    println!(
                        "status:     endpoint present but daemon unreachable ({e}); run `laji daemon stop` to clean up"
                    );
                    Ok(())
                }
            }
        }
    }
}
