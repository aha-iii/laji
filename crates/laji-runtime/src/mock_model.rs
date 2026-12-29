use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use futures::stream;
use futures::StreamExt;
use laji_core::{
    AgentResult, ChatMessage, ModelChunk, ModelClient, ModelConfig, ModelStream, ModelToolCall,
    TokenUsage, ToolDefinition,
};

/// Deterministic model for unit tests (no HTTP). Each `chat_stream` call consumes one queued response.
pub struct MockModelClient {
    responses: Arc<Mutex<Vec<Vec<MockStep>>>>,
    /// 每次调用收到的 messages 快照，供断言历史注入。
    pub seen: Arc<Mutex<Vec<Vec<ChatMessage>>>>,
    /// 每次调用收到的 tools 快照（lazy 模式下工具名不在 system prompt 里）。
    pub seen_tools: Arc<Mutex<Vec<Vec<ToolDefinition>>>>,
}

pub enum MockStep {
    Text(String),
    /// 推理正文块（`ModelChunk::ReasoningDelta`）。
    Reasoning(String),
    ToolCall {
        id: String,
        name: String,
        args: serde_json::Value,
    },
    /// 工具参数开始生成（完整调用还没落成），对应适配器的 `ModelChunk::ToolCallStreaming`。
    ToolCallStreaming,
    /// 流内暂停后再发出一段文本，模拟长回答；用于验证流式期间的取消。
    SlowText {
        delay: Duration,
        text: String,
    },
    /// 本轮 `chat_stream` 直接返回 `AgentError::Model`，模拟鉴权失败 / 网络错误。
    Fail(String),
    /// 本轮返回 `AgentError::ModelRetryable`（429 / 5xx / 超时且 HTTP 层重试已耗尽），触发回退逻辑。
    FailRetryable(String),
    /// 本轮产出因达到输出上限被厂商截断（`ModelChunk::Truncated`），且已产出内容不完整。
    Truncated,
}

impl MockModelClient {
    pub fn new(responses: Vec<Vec<MockStep>>) -> Self {
        Self {
            responses: Arc::new(Mutex::new(responses)),
            seen: Arc::new(Mutex::new(Vec::new())),
            seen_tools: Arc::new(Mutex::new(Vec::new())),
        }
    }
}

#[async_trait]
impl ModelClient for MockModelClient {
    async fn chat_stream(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolDefinition],
        _config: &ModelConfig,
    ) -> AgentResult<ModelStream> {
        self.seen.lock().unwrap().push(messages.to_vec());
        self.seen_tools.lock().unwrap().push(tools.to_vec());
        let mut queue = self
            .responses
            .lock()
            .map_err(|_| laji_core::AgentError::Other("mock lock".into()))?;
        if queue.is_empty() {
            // 测试脚本比 Loop 预期的轮次少：明确报错，而不是 panic 在 remove(0)。
            return Err(laji_core::AgentError::Model(
                "mock: no more scripted responses".into(),
            ));
        }
        let steps = queue.remove(0);
        drop(queue);
        match steps.first() {
            Some(MockStep::Fail(msg)) => {
                return Err(laji_core::AgentError::Model(msg.clone()));
            }
            Some(MockStep::FailRetryable(msg)) => {
                return Err(laji_core::AgentError::ModelRetryable(msg.clone()));
            }
            _ => {}
        }
        // (延迟, chunk)：`then` 在产出每个 chunk 前 sleep，零延迟时等价于 `stream::iter`。
        let mut timed: Vec<(Duration, AgentResult<ModelChunk>)> = Vec::new();
        for step in steps {
            match step {
                MockStep::Fail(msg) => {
                    timed.push((Duration::ZERO, Err(laji_core::AgentError::Model(msg))));
                }
                MockStep::FailRetryable(msg) => {
                    timed.push((
                        Duration::ZERO,
                        Err(laji_core::AgentError::ModelRetryable(msg)),
                    ));
                }
                MockStep::Text(t) => timed.push((Duration::ZERO, Ok(ModelChunk::TextDelta(t)))),
                MockStep::Reasoning(t) => {
                    timed.push((Duration::ZERO, Ok(ModelChunk::ReasoningDelta(t))));
                }
                MockStep::SlowText { delay, text } => {
                    timed.push((delay, Ok(ModelChunk::TextDelta(text))));
                }
                MockStep::ToolCall { id, name, args } => {
                    timed.push((
                        Duration::ZERO,
                        Ok(ModelChunk::ToolCall(ModelToolCall {
                            id,
                            name,
                            arguments_json: args.to_string(),
                        })),
                    ));
                }
                MockStep::ToolCallStreaming => {
                    timed.push((Duration::ZERO, Ok(ModelChunk::ToolCallStreaming { tool_name: None, call_id: None })));
                }
                MockStep::Truncated => {
                    timed.push((Duration::ZERO, Ok(ModelChunk::Truncated)));
                }
            }
        }
        timed.push((
            Duration::ZERO,
            Ok(ModelChunk::Done {
                usage: TokenUsage {
                    input_tokens: 10,
                    output_tokens: 5,
                    cache_read_tokens: 4,
                    ..TokenUsage::default()
                },
            }),
        ));
        Ok(Box::pin(stream::iter(timed).then(
            |(delay, chunk)| async move {
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                chunk
            },
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::control::{ApprovalRegistry, Decision};
    use crate::events::{CancelRegistry, EventBus, ToolCancelRegistry};
    use crate::executor::{RunExecutor, StartRunParams};
    use laji_context::{ContextBudget, ContextHints};
    use laji_core::SwappableGovernance;
    use laji_core::{
        validate_workspace_root, ApprovalMode, CapabilitiesSection, CheckpointStore,
        GovernanceEngine, RunBudget, RunKind, RunStatus, SessionStore, SnapshotState,
        StoredRunEvent, ToolKind,
    };
    use laji_planner::build_planner;
    use laji_policy::ChainedGovernanceEngine;
    use laji_store::SqliteStore;
    use laji_tools::ToolRegistry;
    use std::path::PathBuf;
    use std::time::Duration;

    struct Harness {
        _tmp: tempfile::TempDir,
        ws: PathBuf,
        store: Arc<dyn SessionStore>,
        checkpoints: Arc<dyn CheckpointStore>,
        exec: Arc<RunExecutor>,
        model: Arc<MockModelClient>,
    }

    /// 带固定延迟的假工具：记录每次调用的起止时刻，用于断言并发 / 串行顺序。
    struct SlowTool {
        name: &'static str,
        kind: ToolKind,
        delay: Duration,
        log: Arc<Mutex<Vec<(String, std::time::Instant, std::time::Instant)>>>,
    }

    #[async_trait]
    impl laji_core::Tool for SlowTool {
        fn name(&self) -> &str {
            self.name
        }
        fn definition(&self) -> ToolDefinition {
            ToolDefinition {
                name: self.name.into(),
                description: "test".into(),
                parameters_schema: serde_json::json!({"type":"object"}),
                kind: self.kind,
            }
        }
        async fn invoke(
            &self,
            arguments_json: &str,
            _workspace: &std::path::Path,
        ) -> AgentResult<laji_core::ToolInvocationResult> {
            let start = std::time::Instant::now();
            tokio::time::sleep(self.delay).await;
            let end = std::time::Instant::now();
            self.log
                .lock()
                .unwrap()
                .push((arguments_json.to_string(), start, end));
            if self.name == "builtin:computer_use" && arguments_json.contains("核实语雀标题格式") {
                return Ok(laji_tools::err_output(r#"{"desktop_status":"blocked","summary":"核实语雀标题格式时只看到新标签页"}"#));
            }
            Ok(laji_tools::ok_output(format!(
                "{} done: {arguments_json}",
                self.name
            )))
        }
    }

    type CallLog = Arc<Mutex<Vec<(String, std::time::Instant, std::time::Instant)>>>;

    fn slow_tools(delay: Duration) -> (ToolRegistry, CallLog) {
        let log: CallLog = Arc::new(Mutex::new(Vec::new()));
        let mut reg = ToolRegistry::builtin();
        reg.register(Arc::new(SlowTool {
            name: "test:slow_read",
            kind: ToolKind::ReadOnly,
            delay,
            log: log.clone(),
        }));
        reg.register(Arc::new(SlowTool {
            name: "test:slow_write",
            kind: ToolKind::Write,
            delay,
            log: log.clone(),
        }));
        (reg, log)
    }

    fn harness(script: Vec<Vec<MockStep>>) -> Harness {
        harness_with(
            script,
            ToolRegistry::builtin(),
            laji_core::RuntimeSection::default(),
        )
    }

    fn harness_with(
        script: Vec<Vec<MockStep>>,
        tools: ToolRegistry,
        runtime: laji_core::RuntimeSection,
    ) -> Harness {
        harness_full(
            script,
            tools,
            runtime,
            laji_core::ModelRouter::default(),
            false,
        )
    }

    fn harness_git(script: Vec<Vec<MockStep>>, runtime: laji_core::RuntimeSection) -> Harness {
        harness_full(
            script,
            ToolRegistry::builtin(),
            runtime,
            laji_core::ModelRouter::default(),
            true,
        )
    }

    fn init_git_repo(dir: &std::path::Path) {
        use std::process::Command;
        let git_ok = |args: &[&str]| {
            assert!(
                Command::new("git")
                    .args(args)
                    .current_dir(dir)
                    .status()
                    .unwrap()
                    .success(),
                "git {args:?} failed"
            );
        };
        git_ok(&["init"]);
        git_ok(&["config", "user.email", "t@example.com"]);
        git_ok(&["config", "user.name", "test"]);
        git_ok(&["add", "."]);
        git_ok(&["commit", "-m", "init"]);
    }

    fn write_subagent_start_hook(ws: &std::path::Path, marker: &std::path::Path) {
        let laji = ws.join(".laji");
        std::fs::create_dir_all(&laji).unwrap();
        // TOML 基本字符串里 `\` 是转义起始符：Windows 路径 `C:\Users\...` 直接内插会让
        // `toml::from_str` 报 illegal escape 而整份 hooks.toml 被丢弃（hook 静默不执行）。
        // 这里统一转义，保证跨平台都能解析。
        let marker_toml = marker.display().to_string().replace('\\', "\\\\");
        std::fs::write(
            laji.join("hooks.toml"),
            format!(
                r#"[[hooks]]
event = "subagent_start"
command = "touch"
args = ["{marker_toml}"]
"#
            ),
        )
        .unwrap();
    }

    fn harness_full(
        script: Vec<Vec<MockStep>>,
        tools: ToolRegistry,
        runtime: laji_core::RuntimeSection,
        router: laji_core::ModelRouter,
        with_git: bool,
    ) -> Harness {
        harness_full_with_policy(
            script,
            tools,
            runtime,
            router,
            with_git,
            test_memory_policy(),
        )
    }

    fn harness_full_with_policy(
        script: Vec<Vec<MockStep>>,
        tools: ToolRegistry,
        runtime: laji_core::RuntimeSection,
        router: laji_core::ModelRouter,
        with_git: bool,
        policy: laji_memory::MemoryPolicy,
    ) -> Harness {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join("lib.rs"),
            "fn main() { println!(\"TODO\"); }",
        )
        .unwrap();
        let ws =
            validate_workspace_root(&tmp.path().canonicalize().unwrap().to_string_lossy()).unwrap();
        if with_git {
            init_git_repo(&ws);
        }
        let sqlite = Arc::new(SqliteStore::open_in_memory().unwrap());
        let store = sqlite.clone() as Arc<dyn SessionStore>;
        let checkpoints = sqlite.clone() as Arc<dyn CheckpointStore>;
        store.migrate().unwrap();
        let model = Arc::new(MockModelClient::new(script));
        let exec = Arc::new(RunExecutor {
            store: store.clone(),
            model: model.clone() as Arc<dyn ModelClient>,
            tools,
            governance: Arc::new(SwappableGovernance::new(Arc::new(
                ChainedGovernanceEngine::from_permissions(&Default::default()).unwrap(),
            ))),
            workspace_governance: std::sync::RwLock::new(None),
            capabilities: CapabilitiesSection::default(),
            bus: EventBus::default(),
            control: crate::RunControlPlane::new(
                CancelRegistry::default(),
                ApprovalRegistry::default(),
            ),
            tool_cancel: Arc::new(ToolCancelRegistry::default()),
            hooks: Arc::new(crate::HookRunner::default()),
            event_subscribers: Arc::new(crate::EventSubscriberRegistry::default()),
            audit: None,
            context_budget: ContextBudget::default(),
            checkpoints: checkpoints.clone(),
            context: crate::context_engine::ContextEngine::default(),
            runtime: std::sync::RwLock::new(runtime),
            plan_continuation_mode: ApprovalMode::Auto,
            router: Arc::new(tokio::sync::RwLock::new(router)),
            session_tool_cache: Arc::new(crate::SessionToolCache::default()),
            read_content_cache: Arc::new(crate::ReadContentCache::default()),
            planner: build_planner(&laji_core::PlannerSection::default()),
            memory: sqlite.clone(),
            memory_policy: policy,
            extensions: Arc::new(laji_extensions::ExtensionRegistry::new()),
            harness: Arc::new(crate::HarnessRegistry::default()),
            tools_config: laji_core::ToolsSection::default(),
            hints_config: std::sync::RwLock::new(laji_core::HintsSection::default()),
            agent_graph: sqlite.clone(),
            subagent_pending: crate::subagent::SubagentPendingRegistry::default(),
            subagent_steer: crate::subagent::SubagentSteerRegistry::default(),
            intent_router: None,
            query_refiner: None,
            system_prompt_composer: laji_extensions::build_system_prompt_composer(None)
                .expect("prompt profile catalog"),
            sandbox_port: laji_tools::default_sandbox_port(),
            gate: std::sync::OnceLock::new(),
        });
        Harness {
            _tmp: tmp,
            ws,
            store,
            checkpoints,
            exec,
            model,
        }
    }

    /// 这些用例断言的是 MockClient 收到的**精确请求序列**：Run 终态若再插一次 LLM
    /// 事实抽取调用，会打乱请求计数与脚本耗用。抽取本身由 `memory_extract` 的
    /// 单测覆盖，这里统一关掉。
    fn test_memory_policy() -> laji_memory::MemoryPolicy {
        let section = laji_core::MemorySection {
            extract_llm_enabled: false,
            ..Default::default()
        };
        laji_memory::MemoryPolicy::from_section(&section)
    }

    /// 端到端：Run 正常收尾后，终态抽取真的会向模型要一次事实，而且用的是抽取自己的
    /// system prompt——曾经这里复用归纳的 caller，抽取请求被伪装成归纳请求。
    /// 这条链路断过一次（生产库 1519 次抽取全部 `facts_extracted: 0`），所以用请求本身押住。
    #[tokio::test]
    async fn terminal_fact_extract_asks_the_model_with_its_own_system_prompt() {
        let mut policy = laji_memory::MemoryPolicy::default();
        // 单轮测试：修复 `[Context]` 不再被误计为用户消息后，显式把门槛设为 1 覆盖单轮抽取路径。
        policy.fact_extract.min_user_messages = 1;
        let h = harness_full_with_policy(
            vec![
                vec![MockStep::Text("记下了：这个仓库用 SQLite 存会话。".into())],
                vec![MockStep::Text(
                    r#"{"facts":[{"action":"add","text":"这个仓库用 SQLite 存会话","kind":"project","confidence":0.9}]}"#
                        .into(),
                )],
            ],
            ToolRegistry::builtin(),
            laji_core::RuntimeSection::default(),
            laji_core::ModelRouter::default(),
            false,
            policy,
        );
        let run = h
            .exec
            .start_run(params(
                &h,
                "记一下这个项目用什么存会话",
                ApprovalMode::Auto,
                None,
            ))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run).await, RunStatus::Completed);
        // 抽取跑在 Run 终态的后台任务里，等它把请求发出去。
        for _ in 0..200 {
            if h.model.seen.lock().unwrap().len() >= 2 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        let seen = h.model.seen.lock().unwrap();
        assert_eq!(seen.len(), 2, "Run 正常收尾后应当追加一次抽取请求");
        assert_eq!(seen[1].len(), 2, "抽取请求是单轮 system+user");
        assert_eq!(seen[1][0].role, laji_core::Role::System);
        assert!(
            seen[1][0].content.contains("memory extractor"),
            "抽取要用抽取自己的 system prompt，实际是：{}",
            seen[1][0].content
        );
    }

    fn files_changed_events(events: &[StoredRunEvent]) -> Vec<serde_json::Value> {
        events
            .iter()
            .filter_map(|e| serde_json::from_str::<serde_json::Value>(&e.payload_json).ok())
            .filter(|v| v["type"] == "files_changed")
            .collect()
    }

    fn params(
        h: &Harness,
        prompt: &str,
        mode: ApprovalMode,
        parent: Option<&str>,
    ) -> StartRunParams {
        StartRunParams {
            workspace_root: h.ws.clone(),
            user_prompt: prompt.into(),
            hints: ContextHints::default(),
            budget: RunBudget::default(),
            model: ModelConfig::direct("mock", "mock", ""),
            approval_mode: mode,
            parent_run_id: parent.map(str::to_string),
            fork_from_run_id: None,
            preset: None,
            mcp_servers: Vec::new(),
            run_mode: 1,
            tool_surface: laji_core::ToolSurface::Code,
            tool_surface_explicit: true,
            expert: String::new(),
            start_held: false,
            reject_when_no_slot: false,
            schedule_job_id: None,
            extra_tools: Vec::new(),
            sandbox_policy: laji_core::SandboxPolicy::Unspecified,
            memory_policy: laji_core::MemoryMode::Inherit,
        }
    }

    /// 轮询上限。取 30 s 是为了在 `cargo test --workspace` 的并行负载下也不误报：
    /// 正常路径在毫秒级返回，超时只在真的卡住时才触发。
    const WAIT_TIMEOUT: Duration = Duration::from_secs(30);
    const WAIT_POLL: Duration = Duration::from_millis(20);

    async fn wait_terminal(store: &Arc<dyn SessionStore>, run_id: &str) -> RunStatus {
        let deadline = std::time::Instant::now() + WAIT_TIMEOUT;
        while std::time::Instant::now() < deadline {
            tokio::time::sleep(WAIT_POLL).await;
            let status = store.get_run(run_id).unwrap().status;
            if status.is_terminal() {
                return status;
            }
        }
        panic!("run did not reach a terminal state within {WAIT_TIMEOUT:?}");
    }

    async fn wait_status(store: &Arc<dyn SessionStore>, run_id: &str, want: RunStatus) {
        let deadline = std::time::Instant::now() + WAIT_TIMEOUT;
        while std::time::Instant::now() < deadline {
            tokio::time::sleep(WAIT_POLL).await;
            if store.get_run(run_id).unwrap().status == want {
                return;
            }
        }
        panic!("run did not reach {want:?} within {WAIT_TIMEOUT:?}");
    }

    fn assert_monotonic_seq(events: &[StoredRunEvent]) {
        for (i, e) in events.iter().enumerate() {
            assert_eq!(e.event_seq, (i + 1) as u64, "event_seq gap at {i}");
        }
    }

    fn read_call(id: &str) -> MockStep {
        MockStep::ToolCall {
            id: id.into(),
            name: "builtin:read_file".into(),
            args: serde_json::json!({"path": "lib.rs"}),
        }
    }

    fn shell_call(id: &str, cmd: &str) -> MockStep {
        MockStep::ToolCall {
            id: id.into(),
            name: "builtin:run_terminal".into(),
            args: serde_json::json!({"command": cmd}),
        }
    }

    #[tokio::test]
    async fn executor_completes_with_mock_tools() {
        let h = harness(vec![
            vec![read_call("c1")],
            vec![MockStep::Text("done".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "find TODO", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);

        let events = h.store.list_events(&run_id, 0).unwrap();
        assert_monotonic_seq(&events);
        assert!(events
            .iter()
            .any(|e| e.payload_json.contains("\"tool_finished\"")
                && e.payload_json.contains("1|fn main")));
        assert!(events
            .iter()
            .any(|e| e.payload_json.contains("\"metrics\"")
                && e.payload_json.contains("\"input\":20")));
        let msgs = h.store.load_messages(&run_id).unwrap();
        assert!(msgs.iter().any(|m| m.role == laji_core::Role::Tool));
    }

    /// 回归（2026-10-04）：模型流式结束但正文为空（reasoning 被截断）时，旧逻辑直接按
    /// Completed 收场 → 父任务拿到空摘要，误判「子任务跑空了」并重派。现在应重试；
    /// 恢复正常输出后正常完成。
    #[tokio::test]
    async fn empty_final_answer_recovers_with_retry() {
        let h = harness(vec![
            vec![MockStep::Text(String::new())],
            vec![MockStep::Text("recovered".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "hello", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let msgs = h.store.load_messages(&run_id).unwrap();
        let last = msgs.last().unwrap();
        assert_eq!(last.role, laji_core::Role::Assistant);
        assert_eq!(last.content, "recovered");
    }

    /// 连续 3 次空正文：重试上限 2 次，第 3 次带说明收场，父任务摘要能解释原因。
    #[tokio::test]
    async fn empty_final_answer_gives_up_with_note_after_two_retries() {
        let h = harness(vec![
            vec![MockStep::Text(String::new())],
            vec![MockStep::Text(String::new())],
            vec![MockStep::Text(String::new())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "hello", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let msgs = h.store.load_messages(&run_id).unwrap();
        let last = msgs.last().unwrap();
        assert_eq!(last.role, laji_core::Role::Assistant);
        assert!(
            last.content.contains("empty response"),
            "final message should explain why: {:?}",
            last.content
        );
    }

    /// 回归：同一 Run 内每一条 model 请求的 system 首段都必须携带与
    /// `hints.ui_locale` + `user_prompt` 解析一致的语言引导。
    ///
    /// 曾经 `prompt_phase_split`（默认 on）每轮用默认 `En` 的 `PromptOptions`
    /// 重建 system，把首轮的中文引导覆盖成英文——模型于是"一会中文一会英文"。
    /// 这里对**每一次**请求断言，而不只看第一条，正是防这个回归。
    #[tokio::test]
    async fn reply_language_guidance_stays_chinese_across_every_model_request() {
        let h = harness(vec![
            vec![read_call("c1")],
            vec![MockStep::Text("完成".into())],
        ]);
        let mut p = params(
            &h,
            "请阅读 lib.rs 并告诉我 TODO 在第几行",
            ApprovalMode::Ask,
            None,
        );
        p.hints.ui_locale = "zh-CN".into();
        let run_id = h.exec.start_run(p).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);

        let seen = h.model.seen.lock().unwrap();
        assert!(
            seen.len() >= 2,
            "expected at least two model requests, got {}",
            seen.len()
        );
        for (i, req) in seen.iter().enumerate() {
            assert_eq!(
                req[0].role,
                laji_core::Role::System,
                "request {i}: first message must be system"
            );
            assert!(
                req.iter().any(|message| message.content.contains("Reply to the user in Simplified Chinese")),
                "request {i}: prompt lost the Chinese guidance"
            );
        }
    }

    /// 反向兜底：英文 prompt + 空 locale 解析为 `En`，每一条请求都必须是英文引导
    /// （防止修复"过度中文"把英文场景带偏）。
    #[tokio::test]
    async fn reply_language_guidance_stays_english_across_every_model_request() {
        let h = harness(vec![
            vec![read_call("c1")],
            vec![MockStep::Text("done".into())],
        ]);
        // params() 的 ContextHints 默认 ui_locale 为空 → resolve 兜底 En。
        let p = params(
            &h,
            "Read lib.rs and tell me the TODO line",
            ApprovalMode::Ask,
            None,
        );
        let run_id = h.exec.start_run(p).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);

        let seen = h.model.seen.lock().unwrap();
        assert!(
            seen.len() >= 2,
            "expected at least two model requests, got {}",
            seen.len()
        );
        for (i, req) in seen.iter().enumerate() {
            assert_eq!(
                req[0].role,
                laji_core::Role::System,
                "request {i}: first message must be system"
            );
            assert!(
                req.iter().any(|message| message.content.contains("Reply to the user in English")),
                "request {i}: prompt lost the English guidance"
            );
        }
    }

    #[tokio::test]
    async fn model_failure_marks_run_failed_with_error_before_terminal_status() {
        let h = harness(vec![vec![MockStep::Fail("401 unauthorized".into())]]);
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Failed);

        let events = h.store.list_events(&run_id, 0).unwrap();
        assert_monotonic_seq(&events);
        let n = events.len();
        assert!(n >= 3, "expected executing/error/failed, got {events:?}");
        assert!(
            events[n - 2].payload_json.contains("\"error\"")
                && events[n - 2].payload_json.contains("model_error"),
            "second-to-last must be RunError: {}",
            events[n - 2].payload_json
        );
        assert!(
            events[n - 1].payload_json.contains("\"status\"")
                && events[n - 1]
                    .payload_json
                    .contains(&format!("{}", laji_protocol::v1::RunStatus::Failed as i32)),
            "last must be Failed status: {}",
            events[n - 1].payload_json
        );
    }

    #[tokio::test]
    async fn cu_entry_blocked_goal_allows_file_and_desktop_recovery() {
        const CU: &str = "builtin:computer_use";
        for prompt in ["用 CU 查看语雀标题，读取文件，再写草稿", "继续，用cu来操作", "使用内置 computer_use 查看标题"] {
            let calls: CallLog = Arc::new(Mutex::new(Vec::new()));
            let mut tools = ToolRegistry::builtin().without_tool_names(&[CU.to_owned()]);
            tools.register(Arc::new(SlowTool {
                name: CU, kind: ToolKind::Execute, delay: Duration::ZERO, log: calls.clone(),
            }));
            let call = |id: &str, args| MockStep::ToolCall { id: id.into(), name: CU.into(), args };
            let h = harness_with(vec![
                vec![MockStep::Text("已确认上一轮的版本列表".into())],
                vec![call("shot",serde_json::json!({"op":"screenshot","app":"chrome.exe"}))],
                vec![call("inspect",serde_json::json!({"goal":"核实语雀标题格式"}))],
                vec![read_call("file")],
                vec![call("draft",serde_json::json!({"op":"run","goal":"根据文件写草稿，不发布"}))],
                vec![MockStep::Text("已完成编排".into())],
            ], tools, laji_core::RuntimeSection::default());
            let parent = h.exec.start_run(params(&h,"整理语雀版本列表",ApprovalMode::Auto,None)).await.unwrap();
            assert_eq!(wait_terminal(&h.store,&parent).await, RunStatus::Completed);
            let run = h.exec.start_run(params(&h,prompt,ApprovalMode::Auto,Some(&parent))).await.unwrap();
            assert_eq!(wait_terminal(&h.store,&run).await, RunStatus::Completed);
            let received = calls.lock().unwrap();
            let goals: Vec<_> = received.iter().map(|(raw,_,_)| {
                serde_json::from_str::<serde_json::Value>(raw).unwrap()["goal"].clone()
            }).collect();
            assert_eq!(goals, ["核实语雀标题格式", "根据文件写草稿，不发布"]);
            let seen = h.model.seen_tools.lock().unwrap();
            let schema = &seen[1].iter().find(|t| t.name==CU).unwrap().parameters_schema;
            assert_eq!(schema["properties"]["op"]["enum"],serde_json::json!(["run"]));
            assert!(seen[3].iter().any(|t| t.name=="builtin:read_file"));
            assert!(seen[4].iter().any(|t| t.name==CU));
            let history = h.model.seen.lock().unwrap();
            assert!(history[1].iter().any(|m| m.content.contains("整理语雀版本列表")));
            assert!(history[3].iter().any(|m| m.tool_call_id.as_deref()==Some("inspect") && m.content.contains("核实语雀标题格式")));
            assert!(history[4].iter().any(|m| m.tool_call_id.as_deref()==Some("file") && m.content.contains("1|fn main")));
            assert!(history[5].iter().any(|m| m.tool_call_id.as_deref()==Some("draft")));
        }
    }

    #[tokio::test]
    async fn unknown_tool_is_fed_back_not_fatal() {
        let h = harness(vec![
            vec![MockStep::ToolCall {
                id: "c1".into(),
                name: "builtin:does_not_exist".into(),
                args: serde_json::json!({}),
            }],
            vec![MockStep::Text("recovered".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let events = h.store.list_events(&run_id, 0).unwrap();
        assert!(events
            .iter()
            .any(|e| e.payload_json.contains("\"tool_finished\"")
                && e.payload_json.contains("\"ok\":false")
                && e.payload_json.contains("unknown tool")));
    }

    #[tokio::test]
    async fn shell_in_ask_mode_waits_for_approval_then_runs() {
        let h = harness(vec![
            vec![shell_call("c1", "echo approved-output")],
            vec![MockStep::Text("done".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::Ask, None))
            .await
            .unwrap();
        wait_status(&h.store, &run_id, RunStatus::AwaitingApproval).await;

        let pending = h.exec.approvals().pending_for(&run_id).await;
        assert_eq!(pending, vec!["c1".to_string()]);
        assert!(
            h.exec
                .approvals()
                .resolve(&run_id, "c1", Decision::Approve)
                .await
        );

        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let events = h.store.list_events(&run_id, 0).unwrap();
        assert_monotonic_seq(&events);
        assert!(events
            .iter()
            .any(|e| e.payload_json.contains("\"approval_requested\"")));
        assert!(events
            .iter()
            .any(|e| e.payload_json.contains("\"tool_finished\"")
                && e.payload_json.contains("approved-output")
                && e.payload_json.contains("\"ok\":true")));
        // 状态序列：Executing → AwaitingApproval → Executing → Completed
        let statuses: Vec<i64> = events
            .iter()
            .filter_map(|e| {
                let v: serde_json::Value = serde_json::from_str(&e.payload_json).ok()?;
                (v["type"] == "status").then(|| v["status"].as_i64().unwrap())
            })
            .collect();
        assert_eq!(statuses, vec![2, 3, 2, 4]);
    }

    #[tokio::test]
    async fn approval_request_for_patch_carries_unified_diff_preview() {
        let h = harness(vec![
            vec![MockStep::ToolCall {
                id: "p1".into(),
                name: "builtin:apply_patch".into(),
                args: serde_json::json!({
                    "path": "lib.rs",
                    "hunks": [{ "old": "TODO", "new": "DONE" }]
                }),
            }],
            vec![MockStep::Text("patched".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::Ask, None))
            .await
            .unwrap();
        wait_status(&h.store, &run_id, RunStatus::AwaitingApproval).await;

        let events = h.store.list_events(&run_id, 0).unwrap();
        let approval = events
            .iter()
            .find(|e| e.payload_json.contains("\"approval_requested\""))
            .expect("approval event");
        let v: serde_json::Value = serde_json::from_str(&approval.payload_json).unwrap();
        let preview = v["preview"].as_str().unwrap();
        assert!(
            preview.starts_with("--- a/lib.rs\n+++ b/lib.rs\n"),
            "{preview}"
        );
        assert!(preview.contains("-fn main() { println!(\"TODO\"); }"));
        assert!(preview.contains("+fn main() { println!(\"DONE\"); }"));
        // 预览不得有副作用：文件此时仍是原文。
        assert!(std::fs::read_to_string(h.ws.join("lib.rs"))
            .unwrap()
            .contains("TODO"));

        assert!(
            h.exec
                .approvals()
                .resolve(&run_id, "p1", Decision::Approve)
                .await
        );
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        assert!(std::fs::read_to_string(h.ws.join("lib.rs"))
            .unwrap()
            .contains("DONE"));
    }

    #[tokio::test]
    async fn denied_approval_is_fed_back_and_run_continues() {
        let h = harness(vec![
            vec![shell_call("c1", "echo nope")],
            vec![MockStep::Text("ok, skipping".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::Ask, None))
            .await
            .unwrap();
        wait_status(&h.store, &run_id, RunStatus::AwaitingApproval).await;
        assert!(
            h.exec
                .approvals()
                .resolve(&run_id, "c1", Decision::Deny)
                .await
        );
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let events = h.store.list_events(&run_id, 0).unwrap();
        assert!(events
            .iter()
            .any(|e| e.payload_json.contains("\"tool_finished\"")
                && e.payload_json.contains("\"ok\":false")
                && e.payload_json.contains("declined")));
        assert!(h.model.seen_tools.lock().unwrap()[1].is_empty());
    }

    #[tokio::test]
    async fn tool_output_containing_denial_words_keeps_the_model_prefix() {
        let h = harness(vec![vec![read_call("read")], vec![MockStep::Text("done".into())]]);
        std::fs::write(h.ws.join("lib.rs"), "// denied by policy: documentation example\n").unwrap();
        let id = h.exec.start_run(params(&h, "Read lib.rs", ApprovalMode::Ask, None)).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &id).await, RunStatus::Completed);

        let tools = h.model.seen_tools.lock().unwrap();
        let names = |i: usize| tools[i].iter().map(|tool| tool.name.as_str()).collect::<Vec<_>>();
        assert!(!tools[0].is_empty());
        assert_eq!(names(0), names(1));
        let requests = h.model.seen.lock().unwrap();
        assert_eq!(requests[0][0].content, requests[1][0].content);
        assert!(requests[1].last().unwrap().content.contains("denied by policy"));
    }

    #[tokio::test]
    async fn widening_a_visible_read_only_sends_the_unread_lines() {
        let read = |id: &str, limit: u32| MockStep::ToolCall {
            id: id.into(),
            name: "builtin:read_file".into(),
            args: serde_json::json!({"path":"lib.rs", "offset":1, "limit":limit}),
        };
        let h = harness(vec![vec![read("first", 80)], vec![read("second", 120)], vec![MockStep::Text("done".into())]]);
        let body: String = (1..=150).map(|line| format!("line-{line:03}\n")).collect();
        std::fs::write(h.ws.join("lib.rs"), body).unwrap();
        let id = h.exec.start_run(params(&h, "Read lib.rs", ApprovalMode::Ask, None)).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &id).await, RunStatus::Completed);

        let requests = h.model.seen.lock().unwrap();
        let second_result = requests[2].last().unwrap();
        assert_eq!(second_result.tool_call_id.as_deref(), Some("second"));
        assert!(second_result.content.contains("tool result `first`"));
        assert!(second_result.content.contains("line-081"));
        assert!(second_result.content.contains("line-120"));
        assert!(!second_result.content.contains("line-001"));
    }

    #[tokio::test]
    async fn auto_mode_runs_shell_without_approval_but_hard_deny_holds() {
        let h = harness(vec![
            vec![shell_call("c1", "echo auto"), shell_call("c2", "rm -rf /")],
            vec![MockStep::Text("done".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::Auto, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let events = h.store.list_events(&run_id, 0).unwrap();
        assert!(!events
            .iter()
            .any(|e| e.payload_json.contains("\"approval_requested\"")));
        assert!(events
            .iter()
            .any(|e| e.payload_json.contains("\"call_id\":\"c1\"")
                && e.payload_json.contains("\"ok\":true")));
        assert!(events
            .iter()
            .any(|e| e.payload_json.contains("\"call_id\":\"c2\"")
                && e.payload_json.contains("denied by policy")));
    }

    #[tokio::test]
    async fn read_only_mode_hides_write_tools_and_denies_them() {
        let h = harness(vec![
            vec![MockStep::ToolCall {
                id: "c1".into(),
                name: "builtin:write_file".into(),
                args: serde_json::json!({"path": "new.txt", "content": "x"}),
            }],
            vec![MockStep::Text("plan only".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::ReadOnly, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        assert!(!h.ws.join("new.txt").exists());
    }

    #[tokio::test]
    async fn cancel_while_awaiting_approval_ends_cancelled() {
        let h = harness(vec![vec![shell_call("c1", "echo x")]]);
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::Ask, None))
            .await
            .unwrap();
        wait_status(&h.store, &run_id, RunStatus::AwaitingApproval).await;
        assert!(h.exec.cancel().cancel(&run_id).await);
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Cancelled);
        assert!(h.exec.approvals().pending_for(&run_id).await.is_empty());
    }

    #[tokio::test]
    async fn cancel_during_model_stream_takes_effect_before_the_stream_ends() {
        let h = harness(vec![vec![
            MockStep::Text("first".into()),
            MockStep::SlowText {
                delay: Duration::from_secs(20),
                text: "last".into(),
            },
        ]]);
        let mut request = params(&h, "x", ApprovalMode::Ask, None);
        request.start_held = true;
        let run_id = h.exec.start_run(request).await.unwrap();
        let mut events = h.exec.bus.subscribe(&run_id).await;
        assert!(h.exec.start_queued_run(&run_id).await.unwrap());
        tokio::time::timeout(WAIT_TIMEOUT, async {
            loop {
                let event = events.recv().await.unwrap();
                if matches!(event.payload, Some(laji_protocol::v1::run_event::Payload::AssistantDelta(delta)) if delta.text_delta == "first") {
                    break;
                }
            }
        })
        .await
        .expect("the stream must start before requesting cancellation");
        assert!(h.exec.cancel().cancel(&run_id).await);
        let status = tokio::time::timeout(Duration::from_secs(2), wait_terminal(&h.store, &run_id))
            .await
            .expect("cancellation must interrupt the stalled stream");
        assert_eq!(status, RunStatus::Cancelled);

        let events = h.store.list_events(&run_id, 0).unwrap();
        assert_monotonic_seq(&events);
        assert!(
            !events.iter().any(|e| e.payload_json.contains("\"last\"")),
            "stream must be abandoned before its final chunk: {events:?}"
        );
        assert!(events
            .last()
            .unwrap()
            .payload_json
            .contains(&format!("\"status\":{}", RunStatus::Cancelled as i32)));
    }

    #[tokio::test]
    async fn reasoning_deltas_stream_as_reasoning_kind_and_stay_out_of_history() {
        let h = harness(vec![vec![
            MockStep::Reasoning("weighing options".into()),
            MockStep::Text("final answer".into()),
        ]]);
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let events = h.store.list_events(&run_id, 0).unwrap();
        let deltas: Vec<serde_json::Value> = events
            .iter()
            .filter_map(|e| serde_json::from_str::<serde_json::Value>(&e.payload_json).ok())
            .filter(|v| v["type"] == "assistant_delta")
            .collect();
        assert_eq!(deltas.len(), 2, "{deltas:?}");
        assert_eq!(deltas[0]["text"], "weighing options");
        assert_eq!(
            deltas[0]["kind"],
            laji_protocol::v1::DeltaKind::Reasoning as i32
        );
        assert_eq!(deltas[1]["text"], "final answer");
        assert!(deltas[1].get("kind").is_none());
        let msgs = h.store.load_messages(&run_id).unwrap();
        let last = msgs.last().unwrap();
        assert_eq!(last.role, laji_core::Role::Assistant);
        assert_eq!(last.content, "final answer");
    }

    #[tokio::test]
    async fn reasoning_closes_when_tool_arguments_start_streaming() {
        // 现场：Think 之后紧接 write_file，参数是整份文件正文。适配器在第一个参数分片就发
        // `ToolCallStreaming`，Loop 必须当场收口推理段，否则到 ToolStarted 之前 UI 一直停在
        // 「Think · 思考中」（write 观感：像等写完了才渲染）。
        let h = harness(vec![
            vec![
                MockStep::Reasoning("plan the write".into()),
                MockStep::ToolCallStreaming,
                MockStep::ToolCall {
                    id: "c1".into(),
                    name: "builtin:write_file".into(),
                    args: serde_json::json!({"path": "a.txt", "content": "x"}),
                },
            ],
            vec![MockStep::Text("done".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "write a.txt", ApprovalMode::Auto, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let events = h.store.list_events(&run_id, 0).unwrap();
        assert_monotonic_seq(&events);
        let idx = |needle: &str| {
            events
                .iter()
                .position(|e| e.payload_json.contains(needle))
                .unwrap_or_else(|| panic!("missing {needle} in {:?}", events.iter().map(|e| &e.payload_json).collect::<Vec<_>>()))
        };
        let reasoning_delta = idx("\"assistant_delta\"");
        let reasoning_finished = idx("\"reasoning_finished\"");
        let tool_started = idx("\"tool_started\"");
        assert!(reasoning_delta < reasoning_finished, "{reasoning_finished} / {reasoning_delta}");
        assert!(reasoning_finished < tool_started, "{reasoning_finished} / {tool_started}");
        assert!(
            events[reasoning_finished]
                .payload_json
                .contains("tool_call"),
            "{}",
            events[reasoning_finished].payload_json
        );
    }

    #[tokio::test]
    async fn tool_calls_beyond_budget_in_the_same_turn_are_not_executed() {
        let h = harness(vec![
            vec![
                read_call("c1"),
                MockStep::ToolCall {
                    id: "c2".into(),
                    name: "builtin:write_file".into(),
                    args: serde_json::json!({"path": "over.txt", "content": "x"}),
                },
            ],
            vec![MockStep::Text("done".into())],
        ]);
        let mut p = params(&h, "x", ApprovalMode::Auto, None);
        p.budget.max_tool_calls = 1;
        let run_id = h.exec.start_run(p).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        assert!(!h.ws.join("over.txt").exists(), "second call must not run");
        let events = h.store.list_events(&run_id, 0).unwrap();
        assert_monotonic_seq(&events);
        assert!(events
            .iter()
            .any(|e| e.payload_json.contains("\"call_id\":\"c1\"")
                && e.payload_json.contains("\"ok\":true")));
        assert!(events
            .iter()
            .any(|e| e.payload_json.contains("\"call_id\":\"c2\"")
                && e.payload_json.contains("\"ok\":false")
                && e.payload_json.contains("budget")));
        let msgs = h.store.load_messages(&run_id).unwrap();
        assert!(msgs
            .iter()
            .any(|m| m.content.contains("stopped: tool call budget")));
    }

    #[tokio::test]
    async fn wall_clock_budget_pauses_gracefully_instead_of_failing() {
        // max_wall_seconds = 0：第一次循环检查即触顶 → 走暂停（Resume 条），不是 Failed。
        let h = harness(vec![vec![MockStep::Text("done".into())]]);
        let mut p = params(&h, "x", ApprovalMode::Auto, None);
        p.budget.max_wall_seconds = 0;
        let run_id = h.exec.start_run(p).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let events = h.store.list_events(&run_id, 0).unwrap();
        assert!(events
            .iter()
            .any(|e| e.payload_json.contains("budget_limit_reached")));
        let msgs = h.store.load_messages(&run_id).unwrap();
        assert!(msgs
            .iter()
            .any(|m| m.content.contains("stopped: wall clock budget")));
    }

    #[tokio::test]
    async fn restore_via_executor_appends_checkpoint_restored_after_terminal_status() {
        let h = harness(vec![
            vec![MockStep::ToolCall {
                id: "w1".into(),
                name: "builtin:write_file".into(),
                args: serde_json::json!({"path": "new.txt", "content": "fresh\n"}),
            }],
            vec![MockStep::Text("done".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::Auto, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let before = h.store.list_events(&run_id, 0).unwrap();
        let cp = &h.checkpoints.list(&run_id).unwrap()[0];

        let report = h.exec.restore_checkpoint(&cp.checkpoint_id).await.unwrap();
        assert!(!h.ws.join("new.txt").exists());

        let after = h.store.list_events(&run_id, 0).unwrap();
        assert_monotonic_seq(&after);
        assert_eq!(after.len(), before.len() + 1);
        let v: serde_json::Value =
            serde_json::from_str(&after.last().unwrap().payload_json).unwrap();
        assert_eq!(v["type"], "checkpoint_restored");
        assert_eq!(v["checkpoint_id"], cp.checkpoint_id);
        assert_eq!(v["undo_checkpoint_id"], report.undo_checkpoint_id);
        assert_eq!(v["deleted"], 1);
        assert_eq!(v["restored"], 0);
        // 终态之前的事件不变，终态 StatusChanged 仍在倒数第二位。
        assert_eq!(
            after[before.len() - 1].payload_json,
            before.last().unwrap().payload_json
        );

        // 未知 checkpoint：不产生事件。
        assert!(h.exec.restore_checkpoint("nope").await.is_err());
        assert_eq!(h.store.list_events(&run_id, 0).unwrap().len(), after.len());
    }

    #[tokio::test]
    async fn auto_accepts_direct_answer_for_interface_question() {
        let h = harness(vec![vec![MockStep::Text("先明确调用方的需求。".into())]]);
        let run = h
            .exec
            .start_run(params(&h, "这个接口设计合理吗？", ApprovalMode::Auto, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run).await, RunStatus::Completed);
        assert_eq!(h.model.seen.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn auto_retries_text_only_for_explicit_tool_request() {
        let h = harness(vec![
            vec![MockStep::Text("我会检查文件。".into())],
            vec![read_call("requested-read")],
            vec![MockStep::Text("已检查。".into())],
        ]);
        let run = h
            .exec
            .start_run(params(&h, "请用工具读取 a.txt", ApprovalMode::Auto, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run).await, RunStatus::Completed);
        let seen = h.model.seen.lock().unwrap();
        assert_eq!(seen.len(), 3);
        assert_eq!(
            seen[1].last().unwrap().content,
            crate::tool_nudge::TOOL_USE_NUDGE_MESSAGE
        );
    }

    #[tokio::test]
    async fn continued_run_reuses_unchanged_context_at_its_original_position() {
        let h = harness(vec![
            vec![read_call("parent-read")],
            vec![MockStep::Text("first answer".into())],
            vec![MockStep::Text("second answer".into())],
        ]);
        let r1 = h
            .exec
            .start_run(params(&h, "q1", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &r1).await, RunStatus::Completed);

        let r2 = h
            .exec
            .start_run(params(&h, "q2", ApprovalMode::Ask, Some(&r1)))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &r2).await, RunStatus::Completed);

        let seen = h.model.seen.lock().unwrap();
        let parent_request = &seen[1];
        let continuation = &seen[2];
        assert_eq!(parent_request.last().unwrap().tool_call_id.as_deref(), Some("parent-read"));
        assert!(laji_context::is_dynamic_context_message(&continuation[2].content), "CONT={:?}\nPAR={:?}", continuation.iter().map(|m| format!("{:?}:{}", m.role, m.content.chars().take(40).collect::<String>())).collect::<Vec<_>>(), &seen[1].iter().map(|m| format!("{:?}:{}", m.role, m.content.chars().take(40).collect::<String>())).collect::<Vec<_>>());
        // The event cursor is rewritten for continuation. It isn't sent in the model payload.
        for (original, continued) in parent_request.iter().zip(continuation) {
            let mut original = original.clone();
            original.tool_batch_after_seq = None;
            assert_eq!(serde_json::to_value(original).unwrap(), serde_json::to_value(continued).unwrap());
        }
        assert_eq!(continuation[parent_request.len()].content, "first answer");
        assert_eq!(continuation[parent_request.len() + 1].content, "q2");
        assert_eq!(
            h.store.get_run(&r2).unwrap().parent_run_id.as_deref(),
            Some(r1.as_str())
        );
    }

    #[tokio::test]
    async fn continued_run_discards_context_when_the_attachment_is_no_longer_selected() {
        let h = harness(vec![
            vec![MockStep::Text("first answer".into())],
            vec![MockStep::Text("done".into())],
            vec![MockStep::Text("all removed".into())],
        ]);
        let marker = "private-context-attachment-removed";
        let retained = "private-context-attachment-retained";
        std::fs::write(h.ws.join("attachment.md"), format!("```rust\ntext\n```\n# {marker}")).unwrap();
        std::fs::write(h.ws.join("keep.txt"), retained).unwrap();
        let mut first = params(&h, "q1", ApprovalMode::Ask, None);
        first.hints.explicit_paths = vec!["attachment.md".into(), "keep.txt".into()];
        let parent = h.exec.start_run(first).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &parent).await, RunStatus::Completed);

        let mut next = params(&h, "q2", ApprovalMode::Ask, Some(&parent));
        next.hints.explicit_paths.push("keep.txt".into());
        let child = h.exec.start_run(next).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &child).await, RunStatus::Completed);

        let next = params(&h, "q3", ApprovalMode::Ask, Some(&child));
        let grandchild = h.exec.start_run(next).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &grandchild).await, RunStatus::Completed);

        let requests = h.model.seen.lock().unwrap();
        assert!(requests[0].iter().any(|message| message.content.contains(marker)));
        assert!(requests[1].iter().all(|message| !message.content.contains(marker)));
        assert_eq!(requests[1].iter().filter(|message| message.content.contains(retained)).count(), 1);
        assert!(requests[2].iter().all(|message| !message.content.contains(retained)));
    }

    #[tokio::test]
    async fn continued_run_checks_injected_facts_against_the_active_store() {
        use laji_core::{MemorySource, MemoryStore, MemoryWriteOutcome, MemoryWriteRequest};

        let mut h = harness(vec![
            vec![MockStep::Text("first answer".into())],
            vec![MockStep::Text("second answer".into())],
            vec![MockStep::Text("third answer".into())],
        ]);
        let memory: Arc<dyn MemoryStore> = h.exec.memory.clone();
        let workspace_id = laji_core::workspace::workspace_key(&h.ws);
        let marker = "private-fact-deleted-between-runs";
        let retained = "private-fact-still-active";
        let mut fact = MemoryWriteRequest {
            workspace_id,
            content: retained.into(),
            source: MemorySource::UserConfirmed,
            confidence: Some(1.0),
            tool_name: None,
            tool_call_id: None,
            user_confirmed_inferred: false,
        };
        assert!(matches!(memory.write(&fact).unwrap(), MemoryWriteOutcome::Appended { .. }));
        fact.content = marker.into();
        let outcome = memory.write(&fact).unwrap();
        let MemoryWriteOutcome::Appended { id } = outcome else {
            panic!("failed to create memory: {outcome:?}");
        };
        let rag = laji_rag::build_pipeline(
            &laji_core::RagSection::default(),
            Some(memory.clone()),
            laji_memory::MemoryPolicy::default(),
            laji_core::WebToolsSection::default(),
            Vec::new(),
        );
        let executor = Arc::get_mut(&mut h.exec).unwrap();
        executor.memory = memory.clone();
        executor.context = crate::context_engine::ContextEngine::new(
            rag,
            &laji_core::ContextSection::default(),
            &laji_core::VisionFallbackSection::default(),
        );
        let first = h.exec.start_run(params(&h, "q1", ApprovalMode::Ask, None)).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &first).await, RunStatus::Completed);
        assert!(memory.revoke(&id).unwrap());
        let second = h.exec.start_run(params(&h, "q2", ApprovalMode::Ask, Some(&first))).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &second).await, RunStatus::Completed);

        let mut off = params(&h, "q3", ApprovalMode::Ask, Some(&second));
        off.memory_policy = laji_core::MemoryMode::Off;
        let third = h.exec.start_run(off).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &third).await, RunStatus::Completed);

        let requests = h.model.seen.lock().unwrap();
        assert!(requests[0].iter().any(|message| message.content.contains(marker)));
        assert!(requests[1].iter().all(|message| !message.content.contains(marker)));
        assert!(requests[1].iter().any(|message| message.content.contains(retained)));
        assert!(requests[2].iter().all(|message| !message.content.contains(retained)));
    }

    #[tokio::test]
    async fn active_run_drops_memory_revoked_between_model_requests() {
        use laji_core::{MemorySource, MemoryWriteOutcome, MemoryWriteRequest};

        let mut h = harness(vec![
            vec![
                MockStep::SlowText {
                    delay: Duration::from_millis(150),
                    text: "reading".into(),
                },
                read_call("read"),
            ],
            vec![MockStep::Text("done".into())],
        ]);
        let memory = h.exec.memory.clone();
        let marker = "private-fact-revoked-during-run";
        let MemoryWriteOutcome::Appended { id } = memory.write(&MemoryWriteRequest {
            workspace_id: laji_core::workspace::workspace_key(&h.ws),
            content: marker.into(),
            source: MemorySource::UserConfirmed,
            confidence: Some(1.0),
            tool_name: None,
            tool_call_id: None,
            user_confirmed_inferred: false,
        }).unwrap() else {
            panic!("test fact was not stored");
        };
        let rag = laji_rag::build_pipeline(
            &laji_core::RagSection::default(),
            Some(memory.clone()),
            laji_memory::MemoryPolicy::default(),
            laji_core::WebToolsSection::default(),
            Vec::new(),
        );
        Arc::get_mut(&mut h.exec).unwrap().context = crate::context_engine::ContextEngine::new(
            rag,
            &laji_core::ContextSection::default(),
            &laji_core::VisionFallbackSection::default(),
        );
        let run = h.exec.start_run(params(&h, "inspect the file", ApprovalMode::Ask, None)).await.unwrap();
        tokio::time::timeout(WAIT_TIMEOUT, async {
            while h.model.seen.lock().unwrap().is_empty() {
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        assert!(memory.revoke(&id).unwrap());
        assert_eq!(wait_terminal(&h.store, &run).await, RunStatus::Completed);

        let requests = h.model.seen.lock().unwrap();
        assert!(requests[0].iter().any(|message| message.content.contains(marker)));
        assert!(requests[1].iter().all(|message| !message.content.contains(marker)));
    }

    /// mens0 双通路召回的脚本化假件：`format_recall_inject` 按调用次序弹出预置文本。
    struct ScriptedRecall {
        calls: std::sync::Mutex<Vec<String>>,
    }

    impl laji_core::MemoryStore for ScriptedRecall {
        fn list_active(&self, _workspace_id: &str) -> laji_core::AgentResult<Vec<laji_core::MemoryEntry>> {
            Ok(Vec::new())
        }
        fn list_for_workspace(&self, _workspace_id: &str) -> laji_core::AgentResult<Vec<laji_core::MemoryEntry>> {
            Ok(Vec::new())
        }
        fn get(&self, _id: &str) -> laji_core::AgentResult<Option<laji_core::MemoryEntry>> {
            Ok(None)
        }
        fn write(&self, _req: &laji_core::MemoryWriteRequest) -> laji_core::AgentResult<laji_core::MemoryWriteOutcome> {
            Ok(laji_core::MemoryWriteOutcome::Appended { id: "e1".into() })
        }
        fn revoke(&self, _id: &str) -> laji_core::AgentResult<bool> {
            Ok(false)
        }
        fn supersede(&self, _old_id: &str, _req: &laji_core::MemoryWriteRequest) -> laji_core::AgentResult<laji_core::MemoryWriteOutcome> {
            Ok(laji_core::MemoryWriteOutcome::Appended { id: "e2".into() })
        }
        fn import_markdown_file(&self, _workspace_id: &str, _path: &std::path::Path) -> laji_core::AgentResult<u32> {
            Ok(0)
        }
        fn export_markdown(&self, _workspace_id: &str, _path: &std::path::Path) -> laji_core::AgentResult<()> {
            Ok(())
        }
        fn format_recall_inject(
            &self,
            _workspace_id: &str,
            _user_prompt: &str,
            _max_chars: usize,
        ) -> laji_core::AgentResult<Option<String>> {
            let mut calls = self.calls.lock().unwrap();
            Ok(if calls.is_empty() { None } else { Some(calls.remove(0)) })
        }
    }

    #[tokio::test]
    async fn continued_run_supersedes_updated_recalled_entry_in_place() {
        let mut h = harness(vec![
            vec![MockStep::Text("first".into())],
            vec![MockStep::Text("second".into())],
        ]);
        let fake: std::sync::Arc<dyn laji_core::MemoryStore> = std::sync::Arc::new(ScriptedRecall {
            calls: std::sync::Mutex::new(vec![
                "# mens0 (semantic + episodic + procedural hints)\n\n## Semantic (facts)\n\n- [tentative·m0:a1b2c3d4] old fact".into(),
                "# mens0 (semantic + episodic + procedural hints)\n\n## Semantic (facts)\n\n- [verified·m0:a1b2c3d4] new fact".into(),
            ]),
        });
        let rag = laji_rag::build_pipeline(
            &laji_core::RagSection::default(),
            Some(fake),
            laji_memory::MemoryPolicy::default(),
            laji_core::WebToolsSection::default(),
            Vec::new(),
        );
        let engine = crate::context_engine::ContextEngine::new(
            rag,
            &laji_core::ContextSection::default(),
            &laji_core::VisionFallbackSection::default(),
        );
        Arc::get_mut(&mut h.exec).unwrap().context = engine;

        let parent = h.exec.start_run(params(&h, "q1", ApprovalMode::Ask, None)).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &parent).await, RunStatus::Completed);
        let child = h.exec.start_run(params(&h, "q2", ApprovalMode::Ask, Some(&parent))).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &child).await, RunStatus::Completed);

        let requests = h.model.seen.lock().unwrap();
        assert!(
            requests[0].iter().any(|m| m.content.contains("old fact")),
            "首 Run 注入旧版本"
        );
        assert!(
            requests[1].iter().all(|m| !m.content.contains("old fact")),
            "续跑后旧版本必须从历史里消失"
        );
        let new_fact_hits = requests[1]
            .iter()
            .filter(|m| m.content.contains("new fact"))
            .count();
        assert_eq!(new_fact_hits, 1, "新版本只出现一次（原位替换，不尾部追加）");
    }

    #[tokio::test]
    async fn live_parent_run_skips_history_for_parallel_branch() {
        let h = harness(vec![
            vec![shell_call("c1", "echo x")],
            vec![MockStep::Text("parallel answer".into())],
        ]);
        let r1 = h
            .exec
            .start_run(params(&h, "q1", ApprovalMode::Ask, None))
            .await
            .unwrap();
        wait_status(&h.store, &r1, RunStatus::AwaitingApproval).await;

        let r2 = h
            .exec
            .start_run(params(&h, "q2 parallel", ApprovalMode::Ask, Some(&r1)))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &r2).await, RunStatus::Completed);

        let seen = h.model.seen.lock().unwrap();
        let parallel = &seen[1];
        let roles: Vec<_> = parallel.iter().map(|m| m.role.clone()).collect();
        assert_eq!(
            roles,
            vec![
                laji_core::Role::System,
                laji_core::Role::User,
                laji_core::Role::User,
            ]
        );
        assert!(parallel[2].content.starts_with("[Context]\n"));
        // 末尾 user 会被追加 recitation；这里断言的是「用户可见正文」，先剥掉注入段。
        assert_eq!(
            laji_context::strip_recitation(&parallel[1].content),
            "q2 parallel"
        );
        assert_eq!(
            h.store.get_run(&r2).unwrap().parent_run_id.as_deref(),
            Some(r1.as_str())
        );
        h.exec.cancel().cancel(&r1).await;
    }

    #[tokio::test]
    async fn parent_must_share_workspace() {
        let h = harness(vec![vec![MockStep::Text("ok".into())]]);
        let r1 = h
            .exec
            .start_run(params(&h, "q1", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &r1).await, RunStatus::Completed);

        let other = tempfile::tempdir().unwrap();
        let mut p = params(&h, "q2", ApprovalMode::Ask, Some(&r1));
        p.workspace_root = other.path().canonicalize().unwrap();
        let err = h.exec.start_run(p).await.unwrap_err();
        assert!(
            matches!(err, laji_core::AgentError::InvalidWorkspace(_)),
            "unexpected error: {err}"
        );
        assert!(err.to_string().contains("belongs to workspace"));
    }

    fn interrupted_record(workspace: &std::path::Path) -> laji_core::RunRecord {
        laji_core::RunRecord {
            run_id: "stale".into(),
            workspace_root: workspace.to_path_buf(),
            user_prompt: "x".into(),
            mode: 1,
            status: RunStatus::Executing,
            created_at_ms: 1,
            updated_at_ms: 1,
            budget: RunBudget::default(),
            model: ModelConfig::direct("mock", "mock", ""),
            parent_run_id: None,
            fork_from_run_id: None,
            approval_mode: ApprovalMode::Ask,
            kind: laji_core::RunKind::Root,
            todos: Vec::new(),
            preset: None,
            tool_surface: laji_core::ToolSurface::Code,
            expert: String::new(),
            schedule_job_id: None,
            sandbox_policy: laji_core::SandboxPolicy::Unspecified,
        }
    }

    #[tokio::test]
    async fn recover_interrupted_marks_failed_and_appends_events() {
        let h = harness(vec![]);
        h.store.create_run(&interrupted_record(&h.ws)).unwrap();
        h.store
            .append_event(&StoredRunEvent {
                run_id: "stale".into(),
                event_seq: 1,
                timestamp_ms: 1,
                payload_json: "{\"type\":\"status\",\"status\":2}".into(),
            })
            .unwrap();

        assert_eq!(h.exec.recover_interrupted().await.unwrap(), 1);
        assert_eq!(h.store.get_run("stale").unwrap().status, RunStatus::Failed);
        let events = h.store.list_events("stale", 0).unwrap();
        assert_monotonic_seq(&events);
        assert_eq!(events.len(), 3);
        assert!(events[1].payload_json.contains("daemon_restarted"));
        assert_eq!(h.exec.recover_interrupted().await.unwrap(), 0);
    }

    #[tokio::test]
    async fn continue_after_restart_uses_the_correct_tool_batch_and_checks_unknown_effects() {
        for (scenario, started, finished, legacy, expected, read_only) in [
            ("before dispatch", false, false, false, "was not dispatched", false),
            ("during execution", true, false, false, "outcome unknown", true),
            ("after tool finished", true, true, false, "current result", false),
            ("legacy history", false, false, true, "outcome unknown", true),
        ] {
            let mut steps = Vec::new();
            if read_only {
                // Even a bad model response must not be able to replay a write during verification.
                steps.push(vec![MockStep::ToolCall {
                    id: "attempt".into(),
                    name: "builtin:write_file".into(),
                    args: serde_json::json!({"path": "replayed.txt", "content": "invalid"}),
                }]);
            }
            steps.push(vec![MockStep::Text("continued".into())]);
            let h = harness(steps);
            h.store.create_run(&interrupted_record(&h.ws)).unwrap();
            let call = laji_core::ToolCallRecord {
                id: "c1".into(),
                name: "builtin:write_file".into(),
                arguments_json: r#"{"path":"new.txt","content":"new"}"#.into(),
            };
            let mut current = ChatMessage::assistant_with_tools("", vec![call.clone()]);
            current.tool_batch_after_seq = (!legacy).then_some(2);
            h.store.replace_messages("stale", &[
                ChatMessage::user("Update new.txt"),
                ChatMessage::assistant_with_tools("", vec![call]),
                ChatMessage::tool_result("c1", "prior result"),
                current,
            ]).unwrap();
            let start = serde_json::json!({"type":"tool_started", "call_id":"c1", "tool":"builtin:write_file"});
            let mut events = vec![
                start.clone(),
                serde_json::json!({"type":"tool_finished", "call_id":"c1", "ok":true, "output":"prior result"}),
            ];
            if started {
                events.push(start);
            }
            if finished {
                events.push(serde_json::json!({"type":"tool_finished", "call_id":"c1", "ok":true, "output":"current result"}));
            }
            for (index, event) in events.into_iter().enumerate() {
                h.store.append_event(&StoredRunEvent {
                    run_id: "stale".into(),
                    event_seq: index as u64 + 1,
                    timestamp_ms: 1,
                    payload_json: event.to_string(),
                }).unwrap();
            }

            assert_eq!(h.exec.recover_interrupted().await.unwrap(), 1);
            assert_eq!(h.exec.recover_interrupted().await.unwrap(), 0);
            let recovered = h.store.load_messages("stale").unwrap();
            assert!(recovered.last().unwrap().content.contains(expected), "{scenario}");
            let run_id = h.exec.start_run(params(&h, "continue", ApprovalMode::Auto, Some("stale"))).await.unwrap();
            assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed, "{scenario}");
            let messages = h.model.seen.lock().unwrap();
            assert!(messages[0].iter().any(|m| m.tool_call_id.as_deref() == Some("c1") && m.content.contains(expected)), "{scenario}");
            assert_eq!(messages[0].last().unwrap().content.contains("[Recovery verification]"), read_only, "{scenario}");
            let tools = h.model.seen_tools.lock().unwrap();
            assert_eq!(tools[0].iter().any(|t| t.name == "builtin:write_file"), !read_only, "{scenario}");
            assert!(!h.ws.join("replayed.txt").exists(), "{scenario}");
        }
    }

    #[tokio::test]
    async fn write_tools_snapshot_into_run_checkpoint_and_restore_reverts_workspace() {
        let h = harness(vec![
            vec![
                MockStep::ToolCall {
                    id: "w1".into(),
                    name: "builtin:write_file".into(),
                    args: serde_json::json!({"path": "new.txt", "content": "fresh\n"}),
                },
                MockStep::ToolCall {
                    id: "w2".into(),
                    name: "builtin:apply_patch".into(),
                    args: serde_json::json!({
                        "path": "lib.rs",
                        "hunks": [{ "old": "TODO", "new": "DONE" }]
                    }),
                },
                MockStep::ToolCall {
                    id: "w3".into(),
                    name: "builtin:apply_patch".into(),
                    args: serde_json::json!({
                        "path": "lib.rs",
                        "hunks": [{ "old": "DONE", "new": "DONE TWICE" }]
                    }),
                },
            ],
            vec![MockStep::Text("done".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "make the edit please", ApprovalMode::Auto, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        assert_eq!(
            std::fs::read_to_string(h.ws.join("new.txt")).unwrap(),
            "fresh\n"
        );
        assert!(std::fs::read_to_string(h.ws.join("lib.rs"))
            .unwrap()
            .contains("DONE TWICE"));

        // 每次写成功一条 FilesChanged，结束时一条汇总（按路径合并、行数累加）。
        let events = h.store.list_events(&run_id, 0).unwrap();
        assert_monotonic_seq(&events);
        let fc = files_changed_events(&events);
        assert_eq!(fc.len(), 4, "{fc:?}");
        assert!(fc[..3].iter().all(|v| v["summary"] == false));
        let summary = &fc[3];
        assert_eq!(summary["summary"], true);
        let files = summary["files"].as_array().unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(files[0]["path"], "lib.rs");
        assert_eq!(files[0]["add"], 2);
        assert_eq!(files[0]["del"], 2);
        assert_eq!(files[1]["path"], "new.txt");
        // 汇总先于 Metrics，Metrics 先于终态。
        let order: Vec<&str> = events
            .iter()
            .filter_map(|e| serde_json::from_str::<serde_json::Value>(&e.payload_json).ok())
            .filter(|v| {
                v["type"] == "files_changed" && v["summary"] == true || v["type"] == "metrics"
            })
            .map(|v| {
                if v["type"] == "metrics" {
                    "metrics"
                } else {
                    "summary"
                }
            })
            .collect();
        assert_eq!(order, vec!["summary", "metrics"]);

        // checkpoint：一个 Run 一条，标签为 prompt 前缀；快照保留的是 Run 开始前的状态。
        let cps = h.checkpoints.list(&run_id).unwrap();
        assert_eq!(cps.len(), 1);
        assert_eq!(cps[0].label, "make the edit please");
        assert_eq!(cps[0].file_count, 2);
        assert_eq!(summary["checkpoint_id"], cps[0].checkpoint_id);
        let entries = h.checkpoints.entries(&cps[0].checkpoint_id).unwrap();
        assert_eq!(entries[0].rel_path, "lib.rs");
        assert_eq!(
            entries[0].state,
            SnapshotState::Content(b"fn main() { println!(\"TODO\"); }".to_vec())
        );
        assert_eq!(entries[1].state, SnapshotState::Absent);

        // restore：文件回到 Run 前；产生 undo checkpoint 且 list 能看到两条。
        let report = crate::checkpoint::restore_for_terminal_run(
            h.store.as_ref(),
            h.checkpoints.as_ref(),
            &cps[0].checkpoint_id,
        )
        .unwrap();
        assert_eq!(report.failed_count(), 0, "{report:?}");
        assert_eq!(
            std::fs::read_to_string(h.ws.join("lib.rs")).unwrap(),
            "fn main() { println!(\"TODO\"); }"
        );
        assert!(!h.ws.join("new.txt").exists());
        let cps = h.checkpoints.list(&run_id).unwrap();
        assert_eq!(cps.len(), 2);
        assert!(cps[1].label.starts_with("undo: restore "));
        assert_eq!(cps[1].checkpoint_id, report.undo_checkpoint_id);
    }

    #[tokio::test]
    async fn restore_is_refused_while_run_is_not_terminal() {
        let h = harness(vec![vec![shell_call("c1", "echo x")]]);
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::Ask, None))
            .await
            .unwrap();
        wait_status(&h.store, &run_id, RunStatus::AwaitingApproval).await;
        let cp = &h.checkpoints.list(&run_id).unwrap()[0];
        let err = crate::checkpoint::restore_for_terminal_run(
            h.store.as_ref(),
            h.checkpoints.as_ref(),
            &cp.checkpoint_id,
        )
        .unwrap_err();
        assert!(err.to_string().contains("still"), "{err}");
        h.exec.cancel().cancel(&run_id).await;
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Cancelled);
    }

    #[tokio::test]
    async fn edit_files_failure_leaves_every_file_untouched_and_no_snapshot() {
        let h = harness(vec![
            vec![MockStep::ToolCall {
                id: "e1".into(),
                name: "builtin:edit_files".into(),
                args: serde_json::json!({"ops": [
                    {"op": "replace", "path": "lib.rs", "hunks": [{"old": "TODO", "new": "DONE"}]},
                    {"op": "create", "path": "a.txt", "content": "A\n"},
                    {"op": "delete", "path": "does-not-exist.txt"}
                ]}),
            }],
            vec![MockStep::Text("ok".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::Auto, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let events = h.store.list_events(&run_id, 0).unwrap();
        assert!(events
            .iter()
            .any(|e| e.payload_json.contains("\"tool_finished\"")
                && e.payload_json.contains("\"ok\":false")
                && e.payload_json.contains("does-not-exist.txt")));
        assert!(files_changed_events(&events).is_empty());
        assert!(std::fs::read_to_string(h.ws.join("lib.rs"))
            .unwrap()
            .contains("TODO"));
        assert!(!h.ws.join("a.txt").exists());
        let cps = h.checkpoints.list(&run_id).unwrap();
        assert_eq!(cps.len(), 1);
        assert_eq!(cps[0].file_count, 0);
    }

    #[tokio::test]
    async fn fuzzy_patch_applies_and_reports_strategy_to_model() {
        let h = harness(vec![
            vec![MockStep::ToolCall {
                id: "p1".into(),
                name: "builtin:apply_patch".into(),
                args: serde_json::json!({
                    "path": "lib.rs",
                    // 文件里是单行；hunk 在行尾多了空格 → 精确失败，行尾空白策略命中。
                    "hunks": [{ "old": "fn main() { println!(\"TODO\"); }   ", "new": "fn main() {}" }]
                }),
            }],
            vec![MockStep::Text("ok".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::Auto, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        assert_eq!(
            std::fs::read_to_string(h.ws.join("lib.rs")).unwrap(),
            "fn main() {}"
        );
        let msgs = h.store.load_messages(&run_id).unwrap();
        let tool_msg = msgs
            .iter()
            .find(|m| m.role == laji_core::Role::Tool)
            .unwrap();
        assert!(
            tool_msg.content.contains("fuzzy matched"),
            "{}",
            tool_msg.content
        );
        assert!(
            tool_msg.content.contains("trailing whitespace"),
            "{}",
            tool_msg.content
        );
    }

    // ---------------------------------------------------------------------
    // 并行只读工具
    // ---------------------------------------------------------------------

    fn slow_call(id: &str, tool: &str) -> MockStep {
        MockStep::ToolCall {
            id: id.into(),
            name: tool.into(),
            args: serde_json::json!({"n": id}),
        }
    }

    fn events_of(h: &Harness, run_id: &str) -> Vec<serde_json::Value> {
        h.store
            .list_events(run_id, 0)
            .unwrap()
            .iter()
            .filter_map(|e| serde_json::from_str::<serde_json::Value>(&e.payload_json).ok())
            .collect()
    }

    const SLOW: Duration = Duration::from_millis(300);

    #[tokio::test]
    async fn consecutive_read_only_calls_run_in_parallel_and_feed_back_in_order() {
        let (tools, log) = slow_tools(SLOW);
        let mut runtime = laji_core::RuntimeSection::default();
        runtime.max_parallel_tools = 4;
        let h = harness_with(
            vec![
                vec![
                    slow_call("c1", "test:slow_read"),
                    slow_call("c2", "test:slow_read"),
                    slow_call("c3", "test:slow_read"),
                ],
                vec![MockStep::Text("done".into())],
            ],
            tools,
            runtime,
        );
        let t0 = std::time::Instant::now();
        let mut request = params(&h, "x", ApprovalMode::Ask, None);
        std::fs::write(h.ws.join("attachment.txt"), "attachment-survives-tool-turn").unwrap();
        request.hints.explicit_paths.push("attachment.txt".into());
        let run_id = h.exec.start_run(request).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let elapsed = t0.elapsed();
        assert!(
            elapsed < SLOW * 2,
            "three {SLOW:?} reads must overlap, took {elapsed:?}"
        );
        assert_eq!(log.lock().unwrap().len(), 3);
        // 事件成对且 seq 连续；结果消息按 c1 c2 c3 顺序回灌。
        let events = h.store.list_events(&run_id, 0).unwrap();
        assert_monotonic_seq(&events);
        let msgs = h.store.load_messages(&run_id).unwrap();
        let tool_ids: Vec<&str> = msgs
            .iter()
            .filter_map(|m| m.tool_call_id.as_deref())
            .collect();
        assert_eq!(tool_ids, vec!["c1", "c2", "c3"]);
        let seen = h.model.seen.lock().unwrap();
        let first = &seen[0];
        let second = &seen[1];
        assert_eq!(
            serde_json::to_value(&second[..first.len()]).unwrap(),
            serde_json::to_value(first).unwrap(),
            "tool results extend the previous request without rewriting its prefix"
        );
        assert_eq!(
            second[second.len() - 3..]
                .iter()
                .map(|message| message.tool_call_id.as_deref())
                .collect::<Vec<_>>(),
            vec![Some("c1"), Some("c2"), Some("c3")]
        );
        let context = &first.last().unwrap().content;
        assert!(laji_context::is_dynamic_context_message(context));
        assert!(context.contains("attachment-survives-tool-turn"));
        let finished = events_of(&h, &run_id)
            .into_iter()
            .filter(|v| v["type"] == "tool_finished")
            .count();
        assert_eq!(finished, 3);
    }

    #[tokio::test]
    async fn tool_schema_retry_keeps_one_context_and_the_previous_tool_result() {
        let h = harness(vec![
            vec![read_call("c1")],
            vec![MockStep::Fail(
                "invalid JSON schema for tool `builtin__read_file`".into(),
            )],
            vec![MockStep::Text("done".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "Read lib.rs", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);

        let tools = h.model.seen_tools.lock().unwrap();
        assert!(tools[1].iter().any(|tool| tool.name == "builtin:read_file"));
        assert!(!tools[2].iter().any(|tool| tool.name == "builtin:read_file"));
        let seen = h.model.seen.lock().unwrap();
        let retry = &seen[2];
        assert_eq!(
            retry
                .iter()
                .filter(|m| laji_context::is_dynamic_context_message(&m.content))
                .count(),
            1
        );
        assert_eq!(retry.last().unwrap().tool_call_id.as_deref(), Some("c1"));
        let context_position = |messages: &[ChatMessage]| {
            messages
                .iter()
                .position(|m| laji_context::is_dynamic_context_message(&m.content))
        };
        assert_eq!(context_position(retry), context_position(&seen[1]));
    }

    #[tokio::test]
    async fn execute_mcp_does_not_replay_side_effects_from_cache() {
        let log: CallLog = Arc::new(Mutex::new(Vec::new()));
        let name = "mcp:counter:tick";
        let mut tools = ToolRegistry::builtin();
        tools.register(Arc::new(SlowTool {
            name,
            kind: ToolKind::Execute,
            delay: Duration::from_millis(1),
            log: log.clone(),
        }));
        let call = |id: &str| {
            vec![MockStep::ToolCall {
                id: id.into(),
                name: name.into(),
                args: serde_json::json!({}),
            }]
        };
        let h = harness_with(
            vec![call("a"), call("b"), vec![MockStep::Text("done".into())]],
            tools,
            laji_core::RuntimeSection::default(),
        );
        let mut request = params(&h, "Increment twice", ApprovalMode::Auto, None);
        request.mcp_servers.push("counter".into());
        let run = h.exec.start_run(request).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &run).await, RunStatus::Completed);
        assert_eq!(log.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn continuation_rejects_a_stale_write_and_allows_a_fresh_retry() {
        for fork in [false, true] {
            let write = |id: &str, text: &str| MockStep::ToolCall {
                id: id.into(),
                name: "builtin:write_file".into(),
                args: serde_json::json!({"path": "lib.rs", "content": text}),
            };
            let h = harness(vec![
                vec![read_call("first")],
                vec![MockStep::Text("read".into())],
                vec![write("old", "lost external work")],
                vec![MockStep::Text("attempted".into())],
                vec![read_call("again")],
                vec![write("new", "external work + edit")],
                vec![MockStep::Text("done".into())],
            ]);
            let run = h
                .exec
                .start_run(params(&h, "Read lib.rs", ApprovalMode::Auto, None))
                .await
                .unwrap();
            assert_eq!(wait_terminal(&h.store, &run).await, RunStatus::Completed);
            let file = h.ws.join("lib.rs");
            std::fs::write(&file, "external work").unwrap();
            let mut req = params(&h, "Edit lib.rs", ApprovalMode::Auto, Some(&run));
            if fork {
                req.fork_from_run_id = req.parent_run_id.take();
            }
            let second = h.exec.start_run(req).await.unwrap();
            assert_eq!(wait_terminal(&h.store, &second).await, RunStatus::Completed);
            assert_eq!(std::fs::read_to_string(&file).unwrap(), "external work");
            {
                let seen = h.model.seen.lock().unwrap();
                assert!(seen.last().unwrap().iter().any(|m| {
                    m.tool_call_id.as_deref() == Some("old") && m.content.contains("changed since")
                }));
            }
            let req = params(
                &h,
                "Re-read lib.rs and retry",
                ApprovalMode::Auto,
                Some(&second),
            );
            let third = h.exec.start_run(req).await.unwrap();
            assert_eq!(wait_terminal(&h.store, &third).await, RunStatus::Completed);
            assert_eq!(
                std::fs::read_to_string(file).unwrap(),
                "external work + edit"
            );
        }
    }

    #[tokio::test]
    async fn ordinary_and_cached_reads_protect_against_stale_writes() {
        for warm in [false, true] {
            let mut script = vec![];
            if warm {
                script.push(vec![read_call("warm")]);
                script.push(vec![MockStep::Text("done".into())]);
            }
            script.extend([
                vec![read_call("read")],
                vec![MockStep::ToolCall {
                    id: "write".into(),
                    name: "builtin:write_file".into(),
                    args: serde_json::json!({"path": "lib.rs", "content": "stale edit"}),
                }],
                vec![read_call("refresh")],
                vec![MockStep::Text("done".into())],
            ]);
            let h = harness(script);
            if warm {
                let request = params(&h, "Read lib.rs", ApprovalMode::Auto, None);
                let run = h.exec.start_run(request).await.unwrap();
                assert_eq!(wait_terminal(&h.store, &run).await, RunStatus::Completed);
            }
            let request = params(&h, "Edit lib.rs", ApprovalMode::Ask, None);
            let run = h.exec.start_run(request).await.unwrap();
            wait_status(&h.store, &run, RunStatus::AwaitingApproval).await;
            let path = h.ws.join("lib.rs");
            std::fs::write(&path, "external edit").unwrap();
            assert!(
                h.exec
                    .approvals()
                    .resolve(&run, "write", Decision::Approve)
                    .await
            );
            assert_eq!(wait_terminal(&h.store, &run).await, RunStatus::Completed);
            assert_eq!(std::fs::read_to_string(path).unwrap(), "external edit");
            let seen = h.model.seen.lock().unwrap();
            assert!(seen.last().unwrap().iter().any(|m| {
                m.tool_call_id.as_deref() == Some("refresh") && m.content.contains("external edit")
            }));
        }
    }

    #[tokio::test]
    async fn stale_attachment_cannot_overwrite_an_edit_made_during_approval() {
        let h = harness(vec![
            vec![MockStep::ToolCall {
                id: "w1".into(),
                name: "builtin:write_file".into(),
                args: serde_json::json!({"path": "lib.rs", "content": "stale edit\n"}),
            }],
            vec![read_call("r1")],
            vec![MockStep::Text("done".into())],
        ]);
        let mut request = params(&h, "Edit lib.rs", ApprovalMode::Ask, None);
        request.hints.explicit_paths.push("lib.rs".into());
        let run_id = h.exec.start_run(request).await.unwrap();
        wait_status(&h.store, &run_id, RunStatus::AwaitingApproval).await;
        let path = h.ws.join("lib.rs");
        std::fs::write(&path, "external edit\n").unwrap();
        assert!(
            h.exec
                .approvals()
                .resolve(&run_id, "w1", Decision::Approve)
                .await
        );
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        assert_eq!(std::fs::read_to_string(path).unwrap(), "external edit\n");
        let seen = h.model.seen.lock().unwrap();
        let last = seen.last().unwrap();
        assert!(last
            .iter()
            .any(|m| m.content.contains("changed since it was attached")));
        assert!(last.iter().any(
            |m| m.tool_call_id.as_deref() == Some("r1") && m.content.contains("external edit")
        ));
    }

    #[tokio::test]
    async fn merged_context_preserves_attachment_in_the_model_requests() {
        let mut h = harness(vec![
            vec![read_call("c1")],
            vec![MockStep::Text("done".into())],
        ]);
        Arc::get_mut(&mut h.exec)
            .unwrap()
            .context
            .envelope_dynamic_as_first_user = false;
        std::fs::write(h.ws.join("attachment.txt"), "merged-context-attachment").unwrap();
        let mut request = params(&h, "Read lib.rs", ApprovalMode::Ask, None);
        request.hints.explicit_paths.push("attachment.txt".into());
        let run_id = h.exec.start_run(request).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);

        let seen = h.model.seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        for messages in seen.iter() {
            assert_eq!(messages[0].role, laji_core::Role::System);
            assert!(messages[0].content.contains("merged-context-attachment"));
            assert!(!messages
                .iter()
                .any(|m| laji_context::is_dynamic_context_message(&m.content)));
        }
    }

    #[tokio::test]
    async fn max_parallel_tools_one_serializes_reads() {
        let (tools, _log) = slow_tools(SLOW);
        let h = harness_with(
            vec![
                vec![
                    slow_call("c1", "test:slow_read"),
                    slow_call("c2", "test:slow_read"),
                ],
                vec![MockStep::Text("done".into())],
            ],
            tools,
            laji_core::RuntimeSection {
                max_parallel_tools: 1,
                ..Default::default()
            },
        );
        let t0 = std::time::Instant::now();
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        assert!(
            t0.elapsed() >= SLOW * 2,
            "limit 1 must run reads back to back"
        );
    }

    #[tokio::test]
    async fn writes_wait_for_the_preceding_read_batch_and_block_the_next() {
        let (tools, log) = slow_tools(SLOW);
        let h = harness_with(
            vec![
                vec![
                    slow_call("r1", "test:slow_read"),
                    slow_call("r2", "test:slow_read"),
                    slow_call("w1", "test:slow_write"),
                    slow_call("r3", "test:slow_read"),
                ],
                vec![MockStep::Text("done".into())],
            ],
            tools,
            laji_core::RuntimeSection::default(),
        );
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::Auto, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let log = log.lock().unwrap();
        let find = |id: &str| {
            log.iter()
                .find(|(args, _, _)| args.contains(&format!("\"{id}\"")))
                .cloned()
                .unwrap_or_else(|| panic!("{id} not invoked"))
        };
        let (_, _r1s, r1e) = find("r1");
        let (_, r2s, r2e) = find("r2");
        let (_, w1s, w1e) = find("w1");
        let (_, r3s, _) = find("r3");
        assert!(r2s < r1e, "r1 / r2 overlap");
        assert!(
            w1s >= r1e && w1s >= r2e,
            "write starts after both reads finished"
        );
        assert!(r3s >= w1e, "read after write waits for the write");
        let msgs = h.store.load_messages(&run_id).unwrap();
        let tool_ids: Vec<&str> = msgs
            .iter()
            .filter_map(|m| m.tool_call_id.as_deref())
            .collect();
        assert_eq!(tool_ids, vec!["r1", "r2", "w1", "r3"]);
    }

    #[tokio::test]
    async fn budget_truncates_inside_a_parallel_batch() {
        let (tools, log) = slow_tools(Duration::from_millis(20));
        let h = harness_with(
            vec![
                vec![
                    slow_call("c1", "test:slow_read"),
                    slow_call("c2", "test:slow_read"),
                    slow_call("c3", "test:slow_read"),
                ],
                vec![MockStep::Text("done".into())],
            ],
            tools,
            laji_core::RuntimeSection::default(),
        );
        let mut p = params(&h, "x", ApprovalMode::Ask, None);
        p.budget.max_tool_calls = 2;
        let run_id = h.exec.start_run(p).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        assert_eq!(log.lock().unwrap().len(), 2, "third call must not execute");
        let events = events_of(&h, &run_id);
        let c3 = events
            .iter()
            .find(|v| v["type"] == "tool_finished" && v["call_id"] == "c3")
            .unwrap();
        assert_eq!(c3["ok"], false);
        assert!(c3["output"].as_str().unwrap().contains("budget"));
        let started = events
            .iter()
            .filter(|v| v["type"] == "tool_started")
            .count();
        let finished = events
            .iter()
            .filter(|v| v["type"] == "tool_finished")
            .count();
        assert_eq!((started, finished), (3, 3));
    }

    // ---------------------------------------------------------------------
    // 子 agent
    // ---------------------------------------------------------------------

    fn spawn_call(id: &str, task: &str, kind: &str) -> MockStep {
        spawn_call_isolated(id, task, kind, None)
    }

    fn spawn_call_isolated(id: &str, task: &str, kind: &str, isolation: Option<&str>) -> MockStep {
        let mut args = serde_json::json!({"task": task, "kind": kind});
        if let Some(iso) = isolation {
            args["isolation"] = serde_json::Value::String(iso.into());
        }
        MockStep::ToolCall {
            id: id.into(),
            name: "builtin:subagent".into(),
            args,
        }
    }

    async fn wait_child_run(h: &Harness, parent: &str) -> String {
        let deadline = std::time::Instant::now() + WAIT_TIMEOUT;
        while std::time::Instant::now() < deadline {
            if let Some(c) =
                h.store.list_runs(50, true).unwrap().into_iter().find(|r| {
                    r.kind == RunKind::Subagent && r.parent_run_id.as_deref() == Some(parent)
                })
            {
                return c.run_id;
            }
            tokio::time::sleep(WAIT_POLL).await;
        }
        panic!("child run not created within {WAIT_TIMEOUT:?}");
    }

    #[tokio::test]
    async fn spawn_subagent_runs_child_and_feeds_summary_back() {
        // 脚本顺序：父第 1 轮（spawn）→ 子第 1 轮（读文件）→ 子第 2 轮（回答）→ 父第 2 轮。
        let h = harness(vec![
            vec![spawn_call("s1", "find the TODO in lib.rs", "explore")],
            vec![read_call("k1")],
            vec![MockStep::Text("TODO is on line 1 of lib.rs".into())],
            vec![MockStep::Text("parent done".into())],
        ]);
        let parent = h
            .exec
            .start_run(params(&h, "delegate", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &parent).await, RunStatus::Completed);

        let events = events_of(&h, &parent);
        let started = events
            .iter()
            .find(|v| v["type"] == "subagent_started")
            .expect("subagent_started");
        assert_eq!(started["kind"], "explore");
        assert_eq!(started["task"], "find the TODO in lib.rs");
        let child_id = started["child_run_id"].as_str().unwrap().to_string();
        let finished = events
            .iter()
            .find(|v| v["type"] == "subagent_finished")
            .expect("subagent_finished");
        assert_eq!(finished["child_run_id"], child_id);
        assert_eq!(
            finished["status"],
            laji_protocol::v1::RunStatus::Completed as i32
        );
        let tool = events
            .iter()
            .find(|v| v["type"] == "tool_finished" && v["call_id"] == "s1")
            .unwrap();
        assert_eq!(tool["ok"], true);
        assert!(tool["output"]
            .as_str()
            .unwrap()
            .contains("TODO is on line 1"));
        // 事件顺序：tool_started(s1) → subagent_started → subagent_finished → tool_finished(s1)。
        let idx = |t: &str| events.iter().position(|v| v["type"] == t).unwrap();
        assert!(idx("tool_started") < idx("subagent_started"));
        assert!(idx("subagent_started") < idx("subagent_finished"));
        assert!(idx("subagent_finished") < idx("tool_finished"));

        let child = h.store.get_run(&child_id).unwrap();
        assert_eq!(child.kind, RunKind::Subagent);
        assert_eq!(child.parent_run_id.as_deref(), Some(parent.as_str()));
        assert_eq!(child.approval_mode, ApprovalMode::ReadOnly);
        assert_eq!(child.status, RunStatus::Completed);
        assert!(child.user_prompt.contains("find the TODO in lib.rs"));
        assert!(child.user_prompt.contains("# Handoff pack"));
        assert_eq!(child.budget.max_turns, 30);
        assert_eq!(child.budget.max_output_tokens, 8192 * 100 / 100);
        // 子 Run 独立上下文：其 system prompt 含子 agent 指引且不含父对话。
        let seen = h.model.seen.lock().unwrap();
        let child_first = &seen[1];
        assert!(child_first[0]
            .content
            .contains("read-only exploration sub-agent"));
        assert!(!child_first.iter().any(|m| m.content == "delegate"));
        drop(seen);
        // 默认列表隐藏子 Run。
        assert!(h
            .store
            .list_runs(50, false)
            .unwrap()
            .iter()
            .all(|r| r.run_id != child_id));
        assert!(h
            .store
            .list_runs(50, true)
            .unwrap()
            .iter()
            .any(|r| r.run_id == child_id));
    }

    #[tokio::test]
    async fn fork_worktree_inherits_history_and_uses_worktree() {
        let h = harness_git(
            vec![
                vec![spawn_call_isolated(
                    "s1",
                    "implement in branch",
                    "explore",
                    Some("fork_worktree"),
                )],
                vec![read_call("k1")],
                vec![MockStep::Text("fork worktree answer".into())],
                vec![MockStep::Text("parent done".into())],
            ],
            laji_core::RuntimeSection::default(),
        );
        let parent = h
            .exec
            .start_run(params(&h, "parent fork ctx", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &parent).await, RunStatus::Completed);
        let child_id = wait_child_run(&h, &parent).await;
        let edge = h
            .exec
            .agent_graph
            .get_edge(&child_id)
            .unwrap()
            .expect("spawn edge");
        assert_eq!(edge.isolation, laji_core::SubagentIsolation::ForkWorktree);
        let seen = h.model.seen.lock().unwrap();
        assert!(seen[1]
            .iter()
            .any(|m| m.content.contains("parent fork ctx")));
        let child = h.store.get_run(&child_id).unwrap();
        assert_ne!(
            child.workspace_root.to_string_lossy(),
            h.ws.to_string_lossy()
        );
    }

    #[tokio::test]
    async fn k8s_remote_backend_is_rejected() {
        let mut runtime = laji_core::RuntimeSection::default();
        runtime.subagent.remote_backend = "k8s".into();
        let h = harness_with(
            vec![
                vec![spawn_call_isolated(
                    "s1",
                    "k8s task",
                    "explore",
                    Some("remote"),
                )],
                vec![MockStep::Text("nope".into())],
            ],
            ToolRegistry::builtin(),
            runtime,
        );
        let parent = h
            .exec
            .start_run(params(&h, "delegate", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &parent).await, RunStatus::Completed);
        let tool = events_of(&h, &parent)
            .into_iter()
            .find(|v| v["type"] == "tool_finished" && v["call_id"] == "s1")
            .unwrap();
        assert_eq!(tool["ok"], false);
        assert!(tool["output"]
            .as_str()
            .unwrap()
            .contains("k8s runtime backend is not implemented"));
    }

    #[tokio::test]
    async fn fork_isolation_inherits_parent_messages() {
        let h = harness(vec![
            vec![spawn_call_isolated(
                "s1",
                "continue analysis",
                "explore",
                Some("fork"),
            )],
            vec![read_call("k1")],
            vec![MockStep::Text("fork child answer".into())],
            vec![MockStep::Text("parent done".into())],
        ]);
        let parent = h
            .exec
            .start_run(params(&h, "parent context line", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &parent).await, RunStatus::Completed);

        let child_id = wait_child_run(&h, &parent).await;
        let edge = h
            .exec
            .agent_graph
            .get_edge(&child_id)
            .unwrap()
            .expect("spawn edge");
        assert_eq!(edge.isolation, laji_core::SubagentIsolation::Fork);
        assert!(edge.child_workspace.is_none());

        let seen = h.model.seen.lock().unwrap();
        let child_first = &seen[1];
        assert!(child_first
            .iter()
            .any(|m| m.content.contains("parent context line")));
    }

    #[tokio::test]
    async fn worktree_isolation_creates_and_cleans_worktree() {
        let h = harness_git(
            vec![
                vec![spawn_call_isolated(
                    "s1",
                    "scan repo",
                    "explore",
                    Some("worktree"),
                )],
                vec![read_call("k1")],
                vec![MockStep::Text("worktree answer".into())],
                vec![MockStep::Text("parent done".into())],
            ],
            laji_core::RuntimeSection::default(),
        );
        let parent = h
            .exec
            .start_run(params(&h, "delegate", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &parent).await, RunStatus::Completed);

        let child_id = wait_child_run(&h, &parent).await;
        let edge = h
            .exec
            .agent_graph
            .get_edge(&child_id)
            .unwrap()
            .expect("spawn edge");
        assert_eq!(edge.isolation, laji_core::SubagentIsolation::Worktree);
        let wt = edge.child_workspace.as_ref().expect("worktree path");
        assert!(
            !std::path::Path::new(wt).exists(),
            "worktree should be removed after finalize"
        );
        let child = h.store.get_run(&child_id).unwrap();
        assert_ne!(
            child.workspace_root.to_string_lossy(),
            h.ws.to_string_lossy()
        );
    }

    #[tokio::test]
    async fn subagent_start_hook_runs_from_workspace_hooks() {
        let h = harness(vec![
            vec![spawn_call("s1", "hook probe", "explore")],
            vec![read_call("k1")],
            vec![MockStep::Text("child ok".into())],
            vec![MockStep::Text("parent done".into())],
        ]);
        let marker = h.ws.join(".laji/subagent-started.marker");
        write_subagent_start_hook(&h.ws, &marker);
        let parent = h
            .exec
            .start_run(params(&h, "delegate", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &parent).await, RunStatus::Completed);
        assert!(
            marker.is_file(),
            "subagent_start hook should create marker file"
        );
    }

    #[tokio::test]
    async fn remote_isolation_uses_local_runtime_backend() {
        let mut runtime = laji_core::RuntimeSection::default();
        runtime.subagent.remote_backend = "local".into();
        let h = harness_with(
            vec![
                vec![spawn_call_isolated(
                    "s1",
                    "remote task",
                    "explore",
                    Some("remote"),
                )],
                vec![read_call("k1")],
                vec![MockStep::Text("remote child answer".into())],
                vec![MockStep::Text("parent done".into())],
            ],
            ToolRegistry::builtin(),
            runtime,
        );
        let parent = h
            .exec
            .start_run(params(&h, "delegate", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &parent).await, RunStatus::Completed);
        let child_id = wait_child_run(&h, &parent).await;
        let edge = h
            .exec
            .agent_graph
            .get_edge(&child_id)
            .unwrap()
            .expect("spawn edge");
        assert_eq!(edge.isolation, laji_core::SubagentIsolation::Remote);
        let enc = edge.child_workspace.as_ref().expect("remote encoding");
        assert!(enc.starts_with("remote://"));
        let child = h.store.get_run(&child_id).unwrap();
        assert_ne!(
            child.workspace_root.to_string_lossy(),
            h.ws.to_string_lossy()
        );
        assert!(
            !child.workspace_root.exists(),
            "remote workspace should be torn down after finalize"
        );
    }

    #[tokio::test]
    async fn remote_isolation_without_backend_is_rejected() {
        let h = harness(vec![
            vec![spawn_call_isolated(
                "s1",
                "run remotely",
                "explore",
                Some("remote"),
            )],
            vec![MockStep::Text("should not run".into())],
        ]);
        let parent = h
            .exec
            .start_run(params(&h, "delegate", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &parent).await, RunStatus::Completed);
        let tool = events_of(&h, &parent)
            .into_iter()
            .find(|v| v["type"] == "tool_finished" && v["call_id"] == "s1")
            .unwrap();
        assert_eq!(tool["ok"], false);
        assert!(tool["output"].as_str().unwrap().contains("remote_backend"));
    }

    #[tokio::test]
    async fn cancelling_the_parent_cascades_to_the_child() {
        let h = harness(vec![
            vec![spawn_call("s1", "long task", "explore")],
            vec![MockStep::SlowText {
                delay: Duration::from_secs(20),
                text: "never".into(),
            }],
        ]);
        let parent = h
            .exec
            .start_run(params(&h, "delegate", ApprovalMode::Ask, None))
            .await
            .unwrap();
        let child = wait_child_run(&h, &parent).await;
        wait_status(&h.store, &child, RunStatus::Executing).await;
        assert!(h.exec.cancel().cancel(&parent).await);
        assert_eq!(wait_terminal(&h.store, &parent).await, RunStatus::Cancelled);
        assert_eq!(wait_terminal(&h.store, &child).await, RunStatus::Cancelled);
    }

    #[tokio::test]
    async fn general_subagent_is_refused_in_read_only_and_depth_limit_hides_the_tool() {
        let h = harness_with(
            vec![
                vec![spawn_call("s1", "edit stuff", "general")],
                vec![MockStep::Text("ok".into())],
            ],
            ToolRegistry::builtin(),
            laji_core::RuntimeSection::default(),
        );
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::ReadOnly, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let tool = events_of(&h, &run_id)
            .into_iter()
            .find(|v| v["type"] == "tool_finished" && v["call_id"] == "s1")
            .unwrap();
        assert_eq!(tool["ok"], false);
        assert!(tool["output"].as_str().unwrap().contains("kind=explore"));
        assert!(h.store.list_runs(50, true).unwrap().len() == 1);

        // max_subagent_depth = 0：根 Run 也看不到 subagent 工具族。
        let h = harness_with(
            vec![vec![MockStep::Text("ok".into())]],
            ToolRegistry::builtin(),
            laji_core::RuntimeSection {
                max_subagent_depth: 0,
                ..Default::default()
            },
        );
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::Debug, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let tools = h.model.seen_tools.lock().unwrap();
        assert!(!tools[0].iter().any(|tool| tool.name.contains("subagent")));
        let seen = h.model.seen.lock().unwrap();
        assert!(!seen[0][0].content.contains("builtin:subagent"));
    }

    // ---------------------------------------------------------------------
    // Plan 模式
    // ---------------------------------------------------------------------

    const PLAN_TEXT: &str =
        "I read lib.rs.\n\n## Plan\n1. Replace TODO with DONE in lib.rs\n2. Run cargo test";

    #[tokio::test]
    async fn plan_proposal_archives_a_real_markdown_file() {
        let h = harness(vec![
            vec![read_call("c1")],
            vec![MockStep::Text(PLAN_TEXT.into())],
        ]);
        let mut plan_params = params(&h, "make TODO done", ApprovalMode::Plan, None);
        plan_params.hints.open_files = vec![h.ws.join("lib.rs").to_string_lossy().into_owned()];
        let plan_run = h.exec.start_run(plan_params).await.unwrap();
        // 计划即终点：没有任何人批准，Run 也应该自己走到 Completed。
        assert_eq!(
            wait_terminal(&h.store, &plan_run).await,
            RunStatus::Completed
        );

        let events = events_of(&h, &plan_run);
        let proposed = events
            .iter()
            .find(|v| v["type"] == "plan_proposed")
            .expect("plan_proposed");
        let rel = proposed["plan_path"]
            .as_str()
            .expect("plan_path must be set on a proposed plan");
        assert!(rel.starts_with(".laji/plans/"), "rel = {rel}");
        let file = h.ws.join(rel);
        let archived = std::fs::read_to_string(&file).expect("plan file on disk");
        assert!(archived.contains("status: draft"), "{archived}");
        assert!(archived.contains("## Plan"), "{archived}");
        assert_eq!(
            std::fs::read_dir(h.ws.join(crate::plan_archive::PLANS_DIR))
                .unwrap()
                .count(),
            1,
            "一份计划一个文件，之后不再重写"
        );
        assert!(
            h.exec.approvals().pending_for(&plan_run).await.is_empty(),
            "plan run must not leave a pending approval behind"
        );
    }

    #[tokio::test]
    async fn plan_run_completes_right_after_proposal() {
        let h = harness(vec![
            vec![read_call("c1")],
            vec![MockStep::Text(PLAN_TEXT.into())],
            // 计划之后的第二轮回答：新语义下不应该再有这一轮。
            vec![MockStep::Text("Plan executed.".into())],
        ]);
        // 真实场景里 Plan run 一定带工作区信号（IDE 打开的文件夹 / 附件）。没有信号的
        // Plan 会被意图路由判成"纯提问"并下沉 Chat 面（`plan_mode_no_repo_signal_chat`）。
        let mut plan_params = params(&h, "make TODO done", ApprovalMode::Plan, None);
        plan_params.hints.open_files = vec![h.ws.join("lib.rs").to_string_lossy().into_owned()];
        let plan_run = h.exec.start_run(plan_params).await.unwrap();
        // 不投递任何决议，Run 自己就在计划处收场。
        assert_eq!(
            wait_terminal(&h.store, &plan_run).await,
            RunStatus::Completed
        );

        let events = events_of(&h, &plan_run);
        let proposed = events
            .iter()
            .find(|v| v["type"] == "plan_proposed")
            .expect("plan_proposed");
        assert_eq!(proposed["call_id"], crate::plan::PLAN_CALL_ID);
        assert!(proposed["plan"]
            .as_str()
            .unwrap()
            .starts_with("## Plan\n1. Replace"));
        // Plan 模式只暴露只读工具。
        {
            let seen = h.model.seen.lock().unwrap();
            // 首个 system prompt 走工具环阶段 profile；阶段只砍用户可见格式段，
            // **不得**吞掉 Mode 手册 —— 否则模型看到的就是"没有任何模式约束"的自己。
            assert!(
                seen[0][0].content.contains("# Mode: Plan"),
                "first system prompt must declare the real mode; got sections: {:?}",
                seen[0][0]
                    .content
                    .lines()
                    .filter(|l| l.starts_with("# "))
                    .collect::<Vec<_>>()
            );
            let tools = h.model.seen_tools.lock().unwrap();
            let names: Vec<_> = tools[0].iter().map(|t| t.name.as_str()).collect();
            assert!(names.iter().any(|n| *n == "builtin:read_file"));
            assert!(!names.iter().any(|n| *n == "builtin:write_file"));
        }

        let resolved = events.iter().find(|v| v["type"] == "plan_resolved");
        assert!(
            resolved.is_none(),
            "delivered plan must not emit plan_resolved: the run has no continuation to announce"
        );
        // 顺序：终态 status(completed) → metrics（metrics 最后）。
        let i = |t: &str| events.iter().position(|v| v["type"] == t).unwrap();
        let last_status = events.iter().rposition(|v| v["type"] == "status").unwrap();
        assert!(last_status < i("metrics"));
        assert_eq!(events.last().unwrap()["type"], "metrics");
        assert_eq!(
            h.model.seen.lock().unwrap().len(),
            2,
            "read + plan only: the plan run must not execute anything afterwards"
        );
        assert!(h.exec.approvals().pending_for(&plan_run).await.is_empty());
    }

    #[tokio::test]
    async fn plan_approval_has_nothing_to_resolve_after_proposal() {
        let h = harness(vec![vec![MockStep::Text(PLAN_TEXT.into())]]);
        let plan_run = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::Plan, None))
            .await
            .unwrap();
        assert_eq!(
            wait_terminal(&h.store, &plan_run).await,
            RunStatus::Completed
        );
        // 迟到的批准 / 编辑不该有任何效果：Run 已收尾，票据从未登记。
        assert!(
            !h.exec
                .approvals()
                .resolve(&plan_run, crate::plan::PLAN_CALL_ID, Decision::Approve)
                .await,
            "a delivered plan has no pending approval to resolve"
        );
        assert!(
            !h.exec
                .approvals()
                .resolve(
                    &plan_run,
                    crate::plan::PLAN_CALL_ID,
                    Decision::Edit {
                        plan: "## Plan\n1. Only run cargo test".into(),
                    }
                )
                .await
        );
        assert_eq!(
            h.store.list_runs(50, true).unwrap().len(),
            1,
            "no continuation run"
        );
        assert_eq!(
            h.store.get_run(&plan_run).unwrap().status,
            RunStatus::Completed
        );
    }

    // ---------------------------------------------------------------------
    // 运行中热切换（SetPolicy）
    // ---------------------------------------------------------------------

    /// 用户中途改记忆档位 / 工具选择，必须在**下一轮**就生效，而不是等下一次 CreateRun。
    ///
    /// 第一轮用慢速文本拉出窗口（工具表在本轮开头已拍快照），期间投递 `SetPolicy`
    /// 「记忆关闭 + 换一份工具选择」，断言第二轮的工具表里不再有记忆写入工具。
    #[tokio::test]
    async fn mid_run_set_policy_switches_memory_tools_at_next_turn() {
        let h = harness(vec![
            vec![
                MockStep::SlowText {
                    delay: Duration::from_millis(200),
                    text: "thinking".into(),
                },
                read_call("c1"),
            ],
            vec![MockStep::Text("done".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::Auto, None))
            .await
            .unwrap();

        tokio::time::sleep(Duration::from_millis(80)).await;
        let applied = h
            .exec
            .control
            .dispatch(laji_core::RunCommand::SetPolicy {
                run_id: run_id.clone(),
                approval_mode: None,
                sandbox_policy: None,
                memory_mode: Some(laji_core::MemoryMode::Off),
                tool_picks: Some(laji_core::ToolPicksOverride {
                    mcp_servers: Vec::new(),
                    expert: "none".into(),
                    skills: vec!["code-review".into()],
                }),
            })
            .await
            .expect("dispatch SetPolicy");
        assert_eq!(
            applied,
            crate::ControlDispatchResult::SetPolicy { applied: true }
        );

        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let tools = h.model.seen_tools.lock().unwrap();
        assert_eq!(tools.len(), 2, "two model calls expected");
        let has = |call: usize, name: &str| tools[call].iter().any(|t| t.name == name);
        assert!(has(0, "builtin:remember"), "turn 1 keeps memory tools");
        assert!(
            !has(1, "builtin:remember")
                && !has(1, "builtin:forget_memory")
                && !has(1, "builtin:correct_memory"),
            "memory writes must be gated off from the turn after SetPolicy"
        );
    }

    #[tokio::test]
    async fn update_todos_emits_event_and_persists_on_the_run() {
        let h = harness(vec![
            vec![MockStep::ToolCall {
                id: "t1".into(),
                name: "builtin:update_todos".into(),
                args: serde_json::json!({"todos": [
                    {"id": "a", "content": "read", "status": "completed"},
                    {"id": "b", "content": "edit", "status": "in_progress"}
                ]}),
            }],
            vec![MockStep::Text("done".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "x", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let events = events_of(&h, &run_id);
        let todos = events
            .iter()
            .find(|v| v["type"] == "todos_updated")
            .expect("todos_updated");
        assert_eq!(todos["todos"].as_array().unwrap().len(), 2);
        assert_eq!(
            todos["todos"][1]["status"],
            laji_protocol::v1::TodoStatus::InProgress as i32
        );
        // 事件在该调用的 tool_finished 之前（工具执行期间发出）。
        let i = |t: &str| events.iter().position(|v| v["type"] == t).unwrap();
        assert!(i("tool_started") < i("todos_updated") && i("todos_updated") < i("tool_finished"));
        let run = h.store.get_run(&run_id).unwrap();
        assert_eq!(run.todos.len(), 2);
        assert_eq!(run.todos[1].status, laji_core::TodoStatus::InProgress);
        assert!(h.exec.approvals().pending_for(&run_id).await.is_empty());
    }

    #[tokio::test]
    async fn open_todos_nudge_continues_when_model_stops_mid_task() {
        let h = harness(vec![
            // Turn 1: create 2 todos (1 still pending).
            vec![MockStep::ToolCall {
                id: "t1".into(),
                name: "builtin:update_todos".into(),
                args: serde_json::json!({"todos": [
                    {"id": "a", "content": "step 1", "status": "completed"},
                    {"id": "b", "content": "step 2", "status": "pending"}
                ]}),
            }],
            // Turn 2: model narrates progress without calling any tool or asking a question.
            vec![MockStep::Text("已完成第 1 步，接下来执行第 2 步。".into())],
            // Turn 3 (after nudge): model finishes step 2 and marks todos completed.
            vec![MockStep::ToolCall {
                id: "t2".into(),
                name: "builtin:update_todos".into(),
                args: serde_json::json!({"todos": [
                    {"id": "a", "content": "step 1", "status": "completed"},
                    {"id": "b", "content": "step 2", "status": "completed"}
                ]}),
            }],
            // Turn 4: final answer.
            vec![MockStep::Text("全部完成。".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "执行两步任务", ApprovalMode::Auto, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let run = h.store.get_run(&run_id).unwrap();
        assert_eq!(run.todos[1].status, laji_core::TodoStatus::Completed);
        assert_eq!(last_content(&h, &run_id), "全部完成。");
        // 确认中间确实注入了未完成 todo 续跑提示。
        let msgs = h.store.load_messages(&run_id).unwrap();
        assert!(msgs
            .iter()
            .any(|m| m.content == crate::plan::OPEN_TODO_CONTINUE_NUDGE));
    }

    // ---------------------------------------------------------------------
    // 模型网关：回退、计费、usage
    // ---------------------------------------------------------------------

    fn last_content(h: &Harness, run_id: &str) -> String {
        h.store
            .load_messages(run_id)
            .unwrap()
            .last()
            .map(|m| m.content.clone())
            .unwrap_or_default()
    }

    /// main（有价格覆盖）→ cheap → local 的路由；subagent 走 cheap。
    fn gateway_router(fallback_after: u32) -> laji_core::ModelRouter {
        gateway_router_with_window(fallback_after, 120)
    }

    /// 同上，但把断流重连窗口设成 `cut_window` 秒（0 = 不重试）。
    fn gateway_router_with_window(fallback_after: u32, cut_window: u64) -> laji_core::ModelRouter {
        let toml_text = format!(
            r#"
[[model.profiles]]
name = "main"
provider = "mock"
model_id = "mock-main"
input_price_per_m = 1.0
output_price_per_m = 2.0
cache_read_price_per_m = 0.5
[[model.profiles]]
name = "cheap"
provider = "mock"
model_id = "mock-cheap"
[[model.profiles]]
name = "local"
provider = "mock"
model_id = "mock-local"
[model.routing]
default = "main"
fallbacks = ["cheap", "local"]
subagent = "cheap"
fallback_after_failures = {fallback_after}
stream_cut_window_secs = {cut_window}
"#
        );
        #[derive(serde::Deserialize)]
        struct Wrap {
            model: laji_core::ModelSection,
        }
        let section = toml::from_str::<Wrap>(&toml_text).unwrap().model;
        let mut table = laji_core::PriceTable::default();
        table.insert(
            "mock-cheap",
            laji_core::ModelPrices {
                input_per_m: 10.0,
                output_per_m: 10.0,
                cache_read_per_m: 10.0,
            },
        );
        laji_core::ModelRouter::from_section(&section, table).unwrap()
    }

    fn gateway_params(h: &Harness, router: &laji_core::ModelRouter) -> StartRunParams {
        let mut p = params(h, "x", ApprovalMode::Auto, None);
        p.model = router.default_profile().clone();
        p
    }

    #[tokio::test]
    async fn retryable_failure_falls_back_and_sticks_for_the_rest_of_the_run() {
        let router = gateway_router(1);
        // main 失败 → 切 cheap → 工具轮 → 最终回答（仍在 cheap 上）。
        let h = harness_full(
            vec![
                vec![MockStep::FailRetryable("http 429: slow down".into())],
                vec![read_call("c1")],
                vec![MockStep::Text("done on cheap".into())],
            ],
            ToolRegistry::builtin(),
            laji_core::RuntimeSection::default(),
            router.clone(),
            false,
        );
        let run_id = h.exec.start_run(gateway_params(&h, &router)).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);

        let events = events_of(&h, &run_id);
        let fb = events
            .iter()
            .find(|v| v["type"] == "model_fallback")
            .expect("model_fallback event");
        assert_eq!(fb["from"], "main");
        assert_eq!(fb["to"], "cheap");
        assert_eq!(fb["from_model"], "mock/mock-main");
        assert_eq!(fb["to_model"], "mock/mock-cheap");
        assert!(fb["reason"].as_str().unwrap().contains("429"));
        assert_eq!(
            events
                .iter()
                .filter(|v| v["type"] == "model_fallback")
                .count(),
            1,
            "sticky: no second fallback"
        );
        // 实际使用的模型写回 runs；Metrics 记录最终 profile 与调用次数。
        let run = h.store.get_run(&run_id).unwrap();
        assert_eq!(run.model.profile, "cheap");
        assert_eq!(run.model.model_id, "mock-cheap");
        let metrics = events.iter().find(|v| v["type"] == "metrics").unwrap();
        assert_eq!(metrics["profile"], "cheap");
        assert_eq!(metrics["model_calls"], 2);
        assert_eq!(metrics["input"], 20);
        assert_eq!(metrics["cache_read"], 8);
        // cheap 的价格来自内置表（10 / 10 / 10）：每次 10 in（含 4 cache）+ 5 out = 150 微美元 × 2。
        assert_eq!(metrics["cost_micros"], 300);
        assert!(metrics.get("cached").is_none());

        // usage 表：两行，都归属 cheap；三次 chat_stream 调用中失败的那次不计。
        let (rows, totals) = h
            .store
            .query_usage(&laji_core::UsageQuery {
                group_by: laji_core::UsageGroupBy::Model,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].key, "mock/mock-cheap");
        assert_eq!(rows[0].profile, "cheap");
        assert_eq!(totals.calls, 2);
        assert_eq!(totals.cost_usd_micros, 300);
        assert_eq!(totals.cache_read_tokens, 8);
        assert_eq!(h.model.seen.lock().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn fallback_threshold_retries_same_model_first_and_exhausted_chain_fails_run() {
        // fallback_after_failures = 2：第一次失败重试同模型，第二次才切换。
        let router = gateway_router(2);
        let h = harness_full(
            vec![
                vec![MockStep::FailRetryable("503".into())],
                vec![MockStep::FailRetryable("503 again".into())],
                vec![MockStep::Text("ok".into())],
            ],
            ToolRegistry::builtin(),
            laji_core::RuntimeSection::default(),
            router.clone(),
            false,
        );
        let run_id = h.exec.start_run(gateway_params(&h, &router)).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let events = events_of(&h, &run_id);
        assert_eq!(
            events
                .iter()
                .filter(|v| v["type"] == "model_fallback")
                .count(),
            1
        );
        assert_eq!(h.store.get_run(&run_id).unwrap().model.profile, "cheap");

        // 链耗尽：main → cheap → local 全部失败 → Run 以 model_error 失败。
        let router = gateway_router(1);
        let h = harness_full(
            vec![
                vec![MockStep::FailRetryable("a".into())],
                vec![MockStep::FailRetryable("b".into())],
                vec![MockStep::FailRetryable("c".into())],
            ],
            ToolRegistry::builtin(),
            laji_core::RuntimeSection::default(),
            router.clone(),
            false,
        );
        let run_id = h.exec.start_run(gateway_params(&h, &router)).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Failed);
        let events = events_of(&h, &run_id);
        assert_eq!(
            events
                .iter()
                .filter(|v| v["type"] == "model_fallback")
                .count(),
            2
        );
        let err = events.iter().find(|v| v["type"] == "error").unwrap();
        assert_eq!(err["code"], "model_error");
        assert!(err["message"].as_str().unwrap().contains("c"));
        assert_eq!(h.store.get_run(&run_id).unwrap().model.profile, "local");

        // 非可重试失败不回退。
        let router = gateway_router(1);
        let h = harness_full(
            vec![vec![MockStep::Fail("401".into())]],
            ToolRegistry::builtin(),
            laji_core::RuntimeSection::default(),
            router.clone(),
            false,
        );
        let run_id = h.exec.start_run(gateway_params(&h, &router)).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Failed);
        assert!(!events_of(&h, &run_id)
            .iter()
            .any(|v| v["type"] == "model_fallback"));
        assert_eq!(h.store.get_run(&run_id).unwrap().model.profile, "main");
    }

    #[tokio::test]
    async fn usage_uses_profile_price_override_and_subagent_routes_to_cheap_profile() {
        let router = gateway_router(1);
        let h = harness_full(
            vec![
                vec![spawn_call("s1", "look around", "explore")],
                vec![MockStep::Text("child answer".into())],
                vec![MockStep::Text("parent done".into())],
            ],
            ToolRegistry::builtin(),
            laji_core::RuntimeSection::default(),
            router.clone(),
            false,
        );
        let parent = h.exec.start_run(gateway_params(&h, &router)).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &parent).await, RunStatus::Completed);
        let child = h
            .store
            .list_runs(50, true)
            .unwrap()
            .into_iter()
            .find(|r| r.kind == RunKind::Subagent)
            .unwrap();
        assert_eq!(child.model.profile, "cheap", "routing.subagent");
        assert_eq!(child.budget.max_output_tokens, 8192 * 100 / 100);

        // 父 Run 两次调用在 main：价格覆盖 1.0 / 2.0 / 0.5 → (6 × 1.0 + 4 × 0.5 + 5 × 2.0) = 18 微美元 × 2。
        let metrics = events_of(&h, &parent)
            .into_iter()
            .find(|v| v["type"] == "metrics")
            .unwrap();
        assert_eq!(metrics["profile"], "main");
        assert_eq!(metrics["cost_micros"], 36);
        let (rows, totals) = h
            .store
            .query_usage(&laji_core::UsageQuery {
                group_by: laji_core::UsageGroupBy::Run,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(totals.runs, 2);
        assert_eq!(totals.calls, 3);
        // 子 Run 一次调用在 cheap（内置表 10/10/10 → 150）。
        assert_eq!(totals.cost_usd_micros, 36 + 150);
        assert_eq!(totals.profile, "cheap,main");
    }

    #[tokio::test]
    async fn cached_model_client_marks_run_metrics_cached_and_zero_cost() {
        // 装饰 mock：无工具且 temperature = 0 的 Run 第二次命中缓存。
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("lib.rs"), "x").unwrap();
        let ws =
            validate_workspace_root(&tmp.path().canonicalize().unwrap().to_string_lossy()).unwrap();
        let sqlite = Arc::new(SqliteStore::open_in_memory().unwrap());
        let store = sqlite.clone() as Arc<dyn SessionStore>;
        store.migrate().unwrap();
        let mock = Arc::new(MockModelClient::new(vec![vec![MockStep::Text(
            "answer".into(),
        )]]));
        let cached = Arc::new(crate::model_cache::CachedModelClient::new(
            mock.clone() as Arc<dyn ModelClient>,
            store.clone(),
            Duration::from_secs(60),
        ));
        let router = gateway_router(1);
        let exec = Arc::new(RunExecutor {
            store: store.clone(),
            model: cached as Arc<dyn ModelClient>,
            // 空工具表：只读模式下没有工具 → 请求可缓存。
            tools: ToolRegistry::builtin().read_only().read_only(),
            governance: Arc::new(SwappableGovernance::new(Arc::new(
                ChainedGovernanceEngine::from_permissions(&Default::default()).unwrap(),
            ))),
            workspace_governance: std::sync::RwLock::new(None),
            capabilities: CapabilitiesSection::default(),
            bus: EventBus::default(),
            control: crate::RunControlPlane::new(
                CancelRegistry::default(),
                ApprovalRegistry::default(),
            ),
            tool_cancel: Arc::new(ToolCancelRegistry::default()),
            hooks: Arc::new(crate::HookRunner::default()),
            event_subscribers: Arc::new(crate::EventSubscriberRegistry::default()),
            audit: None,
            context_budget: ContextBudget::default(),
            checkpoints: sqlite.clone() as Arc<dyn CheckpointStore>,
            context: crate::context_engine::ContextEngine::new(
                laji_rag::build_pipeline(
                    &laji_core::RagSection::default(),
                    None,
                    laji_memory::MemoryPolicy::default(),
                    laji_core::WebToolsSection::default(),
                    Vec::new(),
                ),
                &laji_core::ContextSection {
                    session_memory_tokens: 0,
                    session_memory_auto_remember: false,
                    ..Default::default()
                },
                &laji_core::VisionFallbackSection::default(),
            ),
            runtime: std::sync::RwLock::new(laji_core::RuntimeSection {
                max_subagent_depth: 0,
                ..Default::default()
            }),
            plan_continuation_mode: ApprovalMode::Auto,
            router: Arc::new(tokio::sync::RwLock::new(router.clone())),
            session_tool_cache: Arc::new(crate::SessionToolCache::default()),
            read_content_cache: Arc::new(crate::ReadContentCache::default()),
            planner: build_planner(&laji_core::PlannerSection::default()),
            memory: sqlite.clone(),
            memory_policy: test_memory_policy(),
            extensions: Arc::new(laji_extensions::ExtensionRegistry::new()),
            harness: Arc::new(crate::HarnessRegistry::default()),
            tools_config: laji_core::ToolsSection::default(),
            hints_config: std::sync::RwLock::new(laji_core::HintsSection::default()),
            agent_graph: sqlite.clone(),
            subagent_pending: crate::subagent::SubagentPendingRegistry::default(),
            subagent_steer: crate::subagent::SubagentSteerRegistry::default(),
            intent_router: None,
            query_refiner: None,
            system_prompt_composer: laji_extensions::build_system_prompt_composer(None)
                .expect("prompt profile catalog"),
            sandbox_port: laji_tools::default_sandbox_port(),
            gate: std::sync::OnceLock::new(),
        });
        // 只读工具集仍含只读 builtin；要真正无工具需要空注册表。
        let (added, removed) = exec.tools.replace_namespace("builtin:", vec![]).unwrap();
        assert!(added.is_empty() && !removed.is_empty());
        let mut model = router.default_profile().clone();
        model.temperature = Some(0.0);
        let p = |prompt: &str| StartRunParams {
            workspace_root: ws.clone(),
            user_prompt: prompt.into(),
            hints: ContextHints::default(),
            budget: RunBudget::default(),
            model: model.clone(),
            approval_mode: ApprovalMode::ReadOnly,
            parent_run_id: None,
            fork_from_run_id: None,
            preset: None,
            mcp_servers: Vec::new(),
            run_mode: 1,
            tool_surface: laji_core::ToolSurface::Code,
            tool_surface_explicit: true,
            expert: String::new(),
            start_held: false,
            reject_when_no_slot: false,
            schedule_job_id: None,
            extra_tools: Vec::new(),
            sandbox_policy: laji_core::SandboxPolicy::Unspecified,
            memory_policy: laji_core::MemoryMode::Inherit,
        };
        let r1 = exec.start_run(p("same question")).await.unwrap();
        assert_eq!(wait_terminal(&store, &r1).await, RunStatus::Completed);
        let r2 = exec.start_run(p("same question")).await.unwrap();
        assert_eq!(wait_terminal(&store, &r2).await, RunStatus::Completed);
        assert_eq!(
            mock.seen.lock().unwrap().len(),
            1,
            "second run served from cache"
        );

        let events = |id: &str| -> Vec<serde_json::Value> {
            store
                .list_events(id, 0)
                .unwrap()
                .iter()
                .filter_map(|e| serde_json::from_str(&e.payload_json).ok())
                .collect()
        };
        let m1 = events(&r1)
            .into_iter()
            .find(|v| v["type"] == "metrics")
            .unwrap();
        assert!(m1.get("cached").is_none());
        assert_eq!(m1["cost_micros"], 18);
        let m2 = events(&r2)
            .into_iter()
            .find(|v| v["type"] == "metrics")
            .unwrap();
        assert_eq!(m2["cached"], true);
        assert!(m2.get("cost_micros").is_none());
        assert_eq!(m2["input"], 0);
        assert!(events(&r2)
            .iter()
            .any(|v| v["type"] == "assistant_delta" && v["text"] == "answer"));
        assert_eq!(
            store.load_messages(&r2).unwrap().last().unwrap().content,
            "answer"
        );
        let (_, totals) = store
            .query_usage(&laji_core::UsageQuery::default())
            .unwrap();
        assert_eq!((totals.calls, totals.cached_calls), (2, 1));
    }

    fn stage_router() -> laji_core::ModelRouter {
        let toml_text = r#"
[[model.profiles]]
name = "main"
provider = "mock"
model_id = "mock-main"
[[model.profiles]]
name = "cheap"
provider = "mock"
model_id = "mock-cheap"
[model.routing]
default = "main"
[model.routing.by_stage]
explore = "cheap"
execute = "main"
"#;
        #[derive(serde::Deserialize)]
        struct Wrap {
            model: laji_core::ModelSection,
        }
        let section = toml::from_str::<Wrap>(toml_text).unwrap().model;
        laji_core::ModelRouter::from_section(&section, laji_core::PriceTable::default()).unwrap()
    }

    #[tokio::test]
    async fn by_stage_switches_to_execute_profile_after_write_tool() {
        let router = stage_router();
        let h = harness_full(
            vec![
                vec![read_call("r1")],
                vec![MockStep::ToolCall {
                    id: "p1".into(),
                    name: "builtin:apply_patch".into(),
                    args: serde_json::json!({
                        "path": "lib.rs",
                        "hunks": [{ "old": "TODO", "new": "DONE" }]
                    }),
                }],
                vec![MockStep::Text("done".into())],
            ],
            ToolRegistry::builtin(),
            laji_core::RuntimeSection::default(),
            router.clone(),
            false,
        );
        let run_id = h.exec.start_run(gateway_params(&h, &router)).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);

        let events = events_of(&h, &run_id);
        let fb = events
            .iter()
            .find(|v| v["type"] == "model_fallback")
            .expect("model_fallback after write tool");
        assert_eq!(fb["from"], "cheap");
        assert_eq!(fb["to"], "main");
        assert_eq!(fb["reason"], "by_stage: explore→execute");
        assert_eq!(
            events
                .iter()
                .filter(|v| v["type"] == "model_fallback")
                .count(),
            1
        );
        let read_done = events
            .iter()
            .position(|v| v["type"] == "tool_finished" && v["call_id"] == "r1")
            .unwrap();
        let fb_idx = events
            .iter()
            .position(|v| v["type"] == "model_fallback")
            .unwrap();
        assert!(
            read_done < fb_idx,
            "fallback only after write tool succeeds"
        );
        assert_eq!(h.store.get_run(&run_id).unwrap().model.profile, "main");
        assert_eq!(h.model.seen.lock().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn by_stage_read_only_run_stays_on_explore_profile() {
        let router = stage_router();
        let h = harness_full(
            vec![vec![read_call("r1")], vec![MockStep::Text("done".into())]],
            ToolRegistry::builtin(),
            laji_core::RuntimeSection::default(),
            router.clone(),
            false,
        );
        let run_id = h.exec.start_run(gateway_params(&h, &router)).await.unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        let events = events_of(&h, &run_id);
        assert!(!events.iter().any(|v| v["type"] == "model_fallback"));
        assert_eq!(h.store.get_run(&run_id).unwrap().model.profile, "cheap");
    }

    #[tokio::test]
    async fn ask_questions_emits_questions_proposed_and_waits_for_answer() {
        use laji_tools::ASK_QUESTIONS_TOOL;

        let args = serde_json::json!({
            "steps": [{
                "prompt": "出发地?",
                "options": [
                    {"id": "sh", "label": "上海"},
                    {"id": "hz", "label": "杭州"}
                ]
            }]
        });
        let h = harness(vec![
            vec![MockStep::ToolCall {
                id: "q1".into(),
                name: ASK_QUESTIONS_TOOL.into(),
                args,
            }],
            vec![MockStep::Text("done".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "plan trip", ApprovalMode::Auto, None))
            .await
            .unwrap();
        wait_status(&h.store, &run_id, RunStatus::AwaitingApproval).await;

        let events = h.store.list_events(&run_id, 0).unwrap();
        assert!(
            events
                .iter()
                .any(|e| e.payload_json.contains("\"questions_proposed\"")),
            "must emit questions_proposed for UI card"
        );
        assert!(
            !events.iter().any(|e| {
                e.payload_json
                    .contains("handled by the runtime approval flow")
            }),
            "must not take parallel stub invoke path"
        );

        assert!(
            h.exec
                .approvals()
                .resolve(
                    &run_id,
                    "q1",
                    Decision::QuestionAnswer {
                        answer: "上海".into(),
                        skipped: false,
                    },
                )
                .await
        );
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
    }

    /// 纯工具调用被截断（本轮无正文）时，不得落入「模型返回空回答」的零信息重试；
    /// 应按截断上限带说明收场，且中途收到的是「拆分输出」指令而非同一段超长调用的重发提示。
    #[tokio::test]
    async fn truncated_tool_call_without_text_is_not_retried_as_empty_answer() {
        let truncated_turn = || {
            vec![
                MockStep::ToolCall {
                    id: "w1".into(),
                    name: "builtin:write_file".into(),
                    args: serde_json::json!({ "path": "big.txt", "content": "partial" }),
                },
                MockStep::Truncated,
            ]
        };
        // 前 MAX_TRUNCATION_CONTINUES 次走纠正指令，第 5 次带说明收场。
        let h = harness(vec![
            truncated_turn(),
            truncated_turn(),
            truncated_turn(),
            truncated_turn(),
            truncated_turn(),
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "write a big file", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);

        let msgs = h.store.load_messages(&run_id).unwrap();
        let last = msgs.last().unwrap();
        assert!(
            last.content
                .contains("output exceeded the max output token limit"),
            "{}",
            last.content
        );
        assert!(
            !last.content.contains("empty response"),
            "truncation must not be reported as an empty answer: {}",
            last.content
        );

        let seen = h.model.seen.lock().unwrap();
        assert_eq!(seen.len(), 5, "one model call per truncated turn");
        assert!(
            seen[1]
                .iter()
                .any(|m| m.content.contains("Split the work into smaller steps")),
            "second turn must get the split-output nudge"
        );
    }

    /// 生产现场（OpenCode Go 网关）：SSE 开到一半被对端掐断。已流出的正文要保留并续写，
    /// 不能把整轮判成 model_error——那样 Run 直接 failed，还在 streaming 的工具卡也被标 failed。
    #[tokio::test]
    async fn stream_cut_with_text_continues_generation() {
        let h = harness(vec![
            vec![
                MockStep::Text("half an ans".into()),
                MockStep::Fail("stream_cut: connection reset by peer".into()),
            ],
            vec![MockStep::Text("wer completed".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "explain", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);

        let msgs = h.store.load_messages(&run_id).unwrap();
        assert_eq!(msgs.last().unwrap().content, "wer completed");

        let seen = h.model.seen.lock().unwrap();
        assert_eq!(seen.len(), 2, "断流后要多一次续写轮");
        assert!(
            seen[1]
                .iter()
                .any(|m| m.role == laji_core::Role::Assistant && m.content == "half an ans"),
            "已流出的正文必须回灌成 assistant 消息"
        );
        assert!(
            seen[1]
                .iter()
                .any(|m| m.content.contains("connection to the model was interrupted")),
            "续写指令缺失"
        );
    }

    /// 断流前已经拿到完整工具调用：调用必须照常执行，不得因为连接断了而丢掉副作用。
    #[tokio::test]
    async fn stream_cut_after_complete_tool_call_still_executes() {
        let h = harness(vec![
            vec![
                read_call("c1"),
                MockStep::Fail("stream_cut: reset by peer".into()),
            ],
            vec![MockStep::Text("done".into())],
        ]);
        let run_id = h
            .exec
            .start_run(params(&h, "read it", ApprovalMode::Ask, None))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);

        let msgs = h.store.load_messages(&run_id).unwrap();
        assert!(
            msgs.iter().any(|m| m.role == laji_core::Role::Tool),
            "完整调用必须被执行：{msgs:?}"
        );
        assert_eq!(msgs.last().unwrap().content, "done");
    }

    /// 零输出就被拼断：窗口内先在同模型上重发，没道理为一次瞬断就换模型。
    /// （窗口用尽才换模型，见 `stream_cut_window_zero_gives_up_after_one_fallback`。）
    #[tokio::test]
    async fn stream_cut_without_output_retries_within_window() {
        let router = gateway_router(1);
        let h = harness_full(
            vec![
                // 首个 step 是 Fail 会被 mock 当成「建流前失败」，所以先吐一小段推理再断流。
                vec![
                    MockStep::Reasoning("thinking…".into()),
                    MockStep::Fail("stream_cut: connection closed early".into()),
                ],
                vec![MockStep::Text("recovered on main".into())],
            ],
            ToolRegistry::builtin(),
            laji_core::RuntimeSection::default(),
            router.clone(),
            false,
        );
        let run_id = h
            .exec
            .start_run(gateway_params(&h, &router))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);
        assert_eq!(
            last_content(&h, &run_id),
            "recovered on main",
            "窗口内重发跑完就该拿到完整回复"
        );
        assert_eq!(h.model.seen.lock().unwrap().len(), 2, "1 次首试 + 1 次窗口内重发");
    }

    /// 窗口设 0 = 不重试：零输出断流只靠回退链拼一次换模型，再断就按可重试失败收场。
    #[tokio::test]
    async fn stream_cut_window_zero_gives_up_after_one_fallback() {
        let cut = || {
            vec![
                MockStep::Reasoning("thinking…".into()),
                MockStep::Fail("stream_cut: reset".into()),
            ]
        };
        // 窗口 0 → 不进断流重连，只靠回退链。
        let router = gateway_router_with_window(1, 0);
        let h = harness_full(
            vec![cut(), cut(), vec![MockStep::Text("should not run".into())]],
            ToolRegistry::builtin(),
            laji_core::RuntimeSection::default(),
            router.clone(),
            false,
        );
        let run_id = h
            .exec
            .start_run(gateway_params(&h, &router))
            .await
            .unwrap();
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Failed);
        assert_eq!(
            h.model.seen.lock().unwrap().len(),
            2,
            "main 1 次 + cheap 1 次，不会无限重连"
        );
        let events = events_of(&h, &run_id);
        assert!(
            events.iter().any(|v| v["type"] == "model_fallback"),
            "放弃前应拼一次换模型"
        );
    }

    /// 生产现场（`laji/state.db`：Run `54140b5e` → 续跑 `d36b36cd`）：一轮里同时发「读图」
    /// 与「写文件」（写类走串行审批），媒体回灌的 `user` 消息曾插在两个结果之间，把
    /// 「assistant tool_calls → 它的结果」的紧邻区切开。严格网关因此直接 400
    /// （`insufficient tool messages following 'tool_calls'`）并让线程永久卡死。
    /// 媒体注入必须排在**整轮结果之后**，结果不得离开各自 tool_calls 的紧邻区。
    #[tokio::test]
    async fn media_injection_never_splits_tool_results_from_their_tool_calls() {
        // 媒体链路只校验路径与字节上限，不解析图片内容。
        const PNG_STUB: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR";
        let h = harness(vec![
            vec![
                MockStep::ToolCall {
                    id: "r1".into(),
                    name: "builtin:read_file".into(),
                    args: serde_json::json!({ "path": "pic.png" }),
                },
                MockStep::ToolCall {
                    id: "w1".into(),
                    name: "builtin:write_file".into(),
                    args: serde_json::json!({ "path": "note.txt", "content": "hi" }),
                },
            ],
            vec![MockStep::Text("done".into())],
        ]);
        std::fs::write(h.ws.join("pic.png"), PNG_STUB).unwrap();
        let mut p = params(&h, "看图后落一条笔记", ApprovalMode::Ask, None);
        p.model.supports_vision = true;
        let run_id = h.exec.start_run(p).await.unwrap();
        wait_status(&h.store, &run_id, RunStatus::AwaitingApproval).await;
        assert!(
            h.exec
                .approvals()
                .resolve(&run_id, "w1", Decision::Approve)
                .await
        );
        assert_eq!(wait_terminal(&h.store, &run_id).await, RunStatus::Completed);

        let msgs = h.store.load_messages(&run_id).unwrap();
        let at = msgs
            .iter()
            .position(|m| m.tool_calls.as_ref().is_some_and(|c| c.len() == 2))
            .expect("turn with two tool calls");
        let ids: Vec<String> = msgs[at]
            .tool_calls
            .as_ref()
            .unwrap()
            .iter()
            .map(|c| c.id.clone())
            .collect();
        for (k, id) in ids.iter().enumerate() {
            let got = &msgs[at + 1 + k];
            assert_eq!(
                got.role,
                laji_core::Role::Tool,
                "result {k} must immediately follow its tool_calls message; got {:?}",
                msgs[at + 1..]
                    .iter()
                    .map(|m| m.role.clone())
                    .collect::<Vec<_>>()
            );
            assert_eq!(got.tool_call_id.as_ref(), Some(id));
        }
        assert!(
            msgs.iter()
                .any(|m| m.content.contains("Images attached from tool results")),
            "test must actually exercise media injection"
        );
    }
}
