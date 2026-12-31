//! ACP v1 stdio adapter. The Laji host owns runs, permissions, and conversation history.

mod t3;

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::io::{self, BufRead};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use laji_core::validate_workspace_root;
use laji_protocol::v1::{
    run_event::Payload, ApprovalMode, ApproveToolRequest, BudgetLimitKind, CancelRunRequest,
    DeltaKind, QuestionsProposed, RunStatus, StreamRunRequest,
};
use laji_protocol::AgentSessionClient;
use serde_json::{json, Value};
use tokio::io::{AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinSet;

use crate::client::RpcChannel;
use crate::commands::Session;
use crate::render::{describe_error, summarize_args};
use crate::RunOpts;

static NEXT_ID: AtomicU64 = AtomicU64::new(1);
const DEFAULT_MODEL: &str = "laji-default";

type RpcResult = Result<Value, RpcError>;
type RunClient = AgentSessionClient<RpcChannel>;

struct RpcError {
    code: i32,
    message: String,
}

impl RpcError {
    fn invalid(message: impl Into<String>) -> Self {
        Self { code: -32602, message: message.into() }
    }

    fn runtime(message: impl Into<String>) -> Self {
        Self { code: -32603, message: message.into() }
    }
}

impl From<tonic::Status> for RpcError {
    fn from(error: tonic::Status) -> Self {
        Self::runtime(describe_error(&error))
    }
}

#[derive(Default)]
struct AgentSession {
    selection: Selection,
    workspace: String,
    parent: Option<String>,
    cancel: Option<watch::Sender<bool>>,
    read_only: bool,
}

enum Outbound {
    Update(Value),
    Permission {
        session_id: String,
        id: String,
        request: Value,
        reply: oneshot::Sender<bool>,
    },
    Completed {
        session_id: String,
        id: Value,
        parent: Option<String>,
        result: RpcResult,
    },
}

#[derive(Default)]
struct Connection {
    initialized: bool,
    ling_client: bool,
    t3_client: bool,
    sessions: HashMap<String, AgentSession>,
    permissions: HashMap<String, (String, oneshot::Sender<bool>)>,
}

pub async fn serve() -> Result<(), Box<dyn std::error::Error>> {
    let (input_tx, input) = mpsc::channel(32);
    // A blocked terminal read must not keep the Tokio runtime alive after stdout is closed.
    std::thread::Builder::new().name("laji-acp-stdin".into()).spawn(move || {
        for line in io::stdin().lock().lines() {
            if input_tx.blocking_send(line).is_err() {
                break;
            }
        }
    })?;
    connect(input, tokio::io::stdout()).await?;
    Ok(())
}

async fn connect(
    mut input: mpsc::Receiver<io::Result<String>>,
    mut output: impl AsyncWrite + Unpin,
) -> io::Result<()> {
    let mut connection = Connection::default();
    let (tx, mut outbound) = mpsc::channel(64);
    let mut turns = JoinSet::new();
    let result = async {
        loop {
            let reply = tokio::select! {
                line = input.recv() => {
                    let Some(line) = line else { return Ok(()) };
                    connection.receive(&line?, &tx, &mut turns)
                }
                event = outbound.recv() => {
                    event.and_then(|event| connection.outbound(event))
                }
                _ = turns.join_next(), if !turns.is_empty() => None,
            };
            if let Some(reply) = reply {
                let mut line = serde_json::to_vec(&reply)?;
                line.push(b'\n');
                output.write_all(&line).await?;
                output.flush().await?;
            }
        }
    }.await;

    for session in connection.sessions.values_mut() {
        if let Some(cancel) = &session.cancel {
            let _ = cancel.send(true);
        }
    }
    drop(outbound);
    drop(connection);
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        while turns.join_next().await.is_some() {}
    }).await;
    result
}

impl Connection {
    fn receive(
        &mut self,
        line: &str,
        tx: &mpsc::Sender<Outbound>,
        turns: &mut JoinSet<()>,
    ) -> Option<Value> {
        let message: Value = match serde_json::from_str(line) {
            Ok(message) => message,
            Err(_) => return Some(error_reply(Value::Null, -32700, "Invalid JSON")),
        };
        let id = message.get("id");
        if message["jsonrpc"] != "2.0" || id.is_some_and(|id| !id.is_number() && !id.is_string() && !id.is_null()) {
            return Some(error_reply(Value::Null, -32600, "Invalid JSON-RPC message"));
        }

        let Some(method) = message["method"].as_str() else {
            if message.get("method").is_some() || (message.get("result").is_none() && message.get("error").is_none()) {
                return Some(error_reply(id.cloned().unwrap_or_default(), -32600, "Invalid JSON-RPC message"));
            }
            if let Some((_, reply)) = id.and_then(Value::as_str).and_then(|id| self.permissions.remove(id)) {
                let _ = reply.send(permission_granted(&message));
            }
            return None;
        };
        let params = &message["params"];
        if method == "session/cancel" {
            if let Some(cancel) = params["sessionId"].as_str()
                .and_then(|id| self.sessions.get(id))
                .and_then(|session| session.cancel.as_ref())
            {
                let _ = cancel.send(true);
            }
            return id.map(|id| response(id.clone(), Ok(json!({}))));
        }

        let id = id?.clone();
        if method != "initialize" && !self.initialized {
            return Some(error_reply(id, -32000, "Initialize the ACP connection first"));
        }
        if method == "session/prompt" {
            return match self.start_prompt(id.clone(), params, tx, turns) {
                Ok(()) => None,
                Err(error) => Some(response(id, Err(error))),
            };
        }

        let result = match method {
            "initialize" if params["protocolVersion"].as_u64().is_some_and(|version| version > 0) => {
                self.initialized = true;
                self.ling_client = params["clientInfo"]["name"] == "ling";
                self.t3_client = params["clientInfo"]["name"] == "t3-code"
                    || params["info"]["name"] == "t3-code";
                Ok(json!({
                    "protocolVersion": 1,
                    "agentInfo": {"name": "laji", "title": "Laji", "version": env!("CARGO_PKG_VERSION")},
                    "_meta": {"laji/cliLogin": true},
                    "agentCapabilities": {"loadSession": false},
                    "authMethods": []
                }))
            }
            "initialize" => Err(RpcError::invalid("protocolVersion must be a positive integer")),
            "session/new" => self.new_session(params),
            "session/set_config_option" => self.set_config_option(params),
            _ => Err(RpcError { code: -32601, message: format!("Unsupported method: {method}") }),
        };
        Some(response(id, result))
    }

    fn new_session(&mut self, params: &Value) -> RpcResult {
        // ACP clients can supply MCP launch commands and endpoint credentials on every session.
        // The host only connects servers configured through Laji's MCP settings.
        match &params["mcpServers"] {
            Value::Array(servers) if !servers.is_empty() => {
                tracing::debug!(count = servers.len(), "Using Laji MCP settings for ACP session");
            }
            Value::Array(_) | Value::Null => {}
            _ => return Err(RpcError::invalid("mcpServers must be an array")),
        }
        let cwd = params["cwd"].as_str().ok_or_else(|| RpcError::invalid("cwd is required"))?;
        let path = validate_workspace_root(cwd).map_err(|error| RpcError::invalid(error.to_string()))?;
        let workspace = path.into_os_string().into_string().map_err(|_| RpcError::invalid("cwd must be UTF-8"))?;
        let id = format!("laji-{}-{}", std::process::id(), NEXT_ID.fetch_add(1, Ordering::Relaxed));
        // Clients normally omit set_config_option for the advertised current
        // value. Treat the initial Ling selection exactly like clicking Auto.
        let mut session = AgentSession { workspace, ..Default::default() };
        if self.ling_client {
            session.selection.profile = DEFAULT_MODEL.into();
        }
        let options = session.selection.options();
        self.sessions.insert(id.clone(), session);
        Ok(json!({"sessionId": id, "configOptions": options}))
    }

    fn set_config_option(&mut self, params: &Value) -> RpcResult {
        let id = params["sessionId"].as_str().ok_or_else(|| RpcError::invalid("sessionId is required"))?;
        let session = self.sessions.get_mut(id).ok_or_else(unknown_session)?;
        if session.cancel.is_some() { return Err(RpcError::invalid("Session busy")); }
        let mut next = session.selection.clone();
        let value = params["value"].as_str().ok_or_else(||RpcError::invalid("Invalid value"))?;
        let key = params["configId"].as_str().unwrap_or("");
        let options = next.options();
        if !options.as_array().unwrap().iter().any(|o| o["id"]==key &&
            o["options"].as_array().unwrap().iter().any(|v|v["value"]==value)) {
            return Err(RpcError::invalid("Unsupported session option"));
        }
        match key {
            "model" => { next.profile=value.to_string(); next.effort.clear(); }
            "thought_level" => next.effort=value.to_string(),
            _ => return Err(RpcError::invalid("Unknown option")),
        }
        session.selection=next;
        Ok(json!({"configOptions":session.selection.options()}))
    }

    fn start_prompt(
        &mut self,
        id: Value,
        params: &Value,
        tx: &mpsc::Sender<Outbound>,
        turns: &mut JoinSet<()>,
    ) -> Result<(), RpcError> {
        let session_id = params["sessionId"].as_str().ok_or_else(|| RpcError::invalid("sessionId is required"))?;
        let session = self.sessions.get_mut(session_id).ok_or_else(unknown_session)?;
        if session.cancel.is_some() {
            return Err(RpcError::invalid("This session already has a running prompt"));
        }
        let prompt = prompt_text(&params["prompt"])?;
        let prompt = if self.t3_client {
            let (prompt, read_only) = t3::normalize(&prompt);
            if prompt.trim().is_empty() {
                return Err(RpcError::invalid("Prompt is empty"));
            }
            if let Some(read_only) = read_only {
                session.read_only = read_only;
            }
            prompt.to_owned()
        } else {
            prompt
        };
        let read_only = session.read_only;
        let (cancel, cancelled) = watch::channel(false);
        session.cancel = Some(cancel);
        let mut parent = session.parent.clone();
        let workspace = session.workspace.clone();
        let turn = Turn { selection:session.selection.clone(), session_id: session_id.into(), tx: tx.clone() };
        turns.spawn(async move {
            let result = turn.run(workspace, prompt, read_only, &mut parent, cancelled).await;
            let _ = turn.tx.send(Outbound::Completed {
                session_id: turn.session_id, id, parent, result,
            }).await;
        });
        Ok(())
    }

    fn outbound(&mut self, event: Outbound) -> Option<Value> {
        let reply = match event {
            Outbound::Update(update) => update,
            Outbound::Permission { session_id, id, request, reply } => {
                if reply.is_closed() {
                    return None;
                }
                self.permissions.insert(id, (session_id, reply));
                request
            }
            Outbound::Completed { session_id, id, parent, result } => {
                self.permissions.retain(|_, (owner, _)| owner != &session_id);
                if let Some(session) = self.sessions.get_mut(&session_id) {
                    session.parent = parent;
                    session.cancel = None;
                }
                response(id, result)
            }
        };
        Some(reply)
    }
}

fn unknown_session() -> RpcError {
    RpcError { code: -32002, message: "Unknown Laji session".into() }
}

#[derive(Clone, Default)]
struct Selection {
    profile: String,
    effort: String,
}
impl Selection {
    fn options(&self) -> Value {
        let mut choices=vec![json!({"value":DEFAULT_MODEL,"name":"Auto (Laji)"})];
        let mut adjustable=false;
        if let Ok(router)=crate::login::catalog() {
            for p in router.profiles() {
                let host=p.base_url.split_once("://").map(|(_,s)|s.split('/').next().unwrap_or("")).unwrap_or("");
                if p.profile==self.profile {
                    adjustable=p.supports_reasoning && (p.provider=="anthropic" || matches!(host,"api.deepseek.com"|"opencode.ai"|"api.openai.com"|"openrouter.ai"));
                }
                choices.push(json!({"value":p.profile,"name":format!("{}  ({})",p.model_id,p.profile)}));
            }
        }
        let mut result=vec![json!({"id":"model","name":"Model","category":"model","type":"select",
            "currentValue":if self.profile.is_empty(){DEFAULT_MODEL}else{&self.profile},"options":choices})];
        if adjustable {
            result.push(json!({"id":"thought_level","name":"Reasoning effort","category":"thought_level","type":"select",
                "currentValue":if self.effort.is_empty(){"default"}else{&self.effort},
                "options":[{"value":"default","name":"Default"},{"value":"low","name":"Low"},{"value":"high","name":"High"}]}));
        }
        Value::Array(result)
    }
}

fn prompt_text(content: &Value) -> Result<String, RpcError> {
    let blocks = content.as_array().ok_or_else(|| RpcError::invalid("prompt must contain text blocks"))?;
    let mut text = Vec::with_capacity(blocks.len());
    for block in blocks {
        if block["type"] != "text" {
            return Err(RpcError::invalid("Laji ACP currently accepts text prompts"));
        }
        text.push(block["text"].as_str().ok_or_else(|| RpcError::invalid("Missing text in prompt block"))?);
    }
    let prompt = text.join("\n");
    if prompt.trim().is_empty() {
        return Err(RpcError::invalid("Prompt is empty"));
    }
    Ok(prompt)
}

fn permission_granted(message: &Value) -> bool {
    message.get("error").is_none()
        && message["result"]["outcome"]["outcome"] == "selected"
        && message["result"]["outcome"]["optionId"] == "allow-once"
}

fn response(id: Value, result: RpcResult) -> Value {
    match result {
        Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
        Err(error) => error_reply(id, error.code, &error.message),
    }
}

fn error_reply(id: Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

struct Turn {
    selection: Selection,
    session_id: String,
    tx: mpsc::Sender<Outbound>,
}

type Follow<'a> = Pin<Box<dyn Future<Output = Result<&'static str, RpcError>> + Send + 'a>>;

impl Turn {
    async fn run(
        &self,
        workspace: String,
        prompt: String,
        read_only: bool,
        parent: &mut Option<String>,
        mut cancelled: watch::Receiver<bool>,
    ) -> RpcResult {
        // An explicit picker selection on a fresh install must never be
        // silently routed through the host's unrelated legacy fallback.
        if !self.selection.profile.is_empty() && !crate::in_process::prefer_external_daemon()
            && !laji_core::config_file_path().exists() {
            return Err(RpcError::runtime("no API key: run laji login for the selected profile"));
        }
        let opts = RunOpts { workspace: Some(workspace), ..Default::default() };
        let mut session = tokio::select! {
            biased;
            _ = cancelled.changed() => return Ok(json!({"stopReason": "cancelled"})),
            result = Session::open(&opts, false) => {
                result.map_err(|error| RpcError::runtime(describe_error(error.as_ref())))?
            }
        };
        if self.selection.profile.is_empty() || self.selection.profile == DEFAULT_MODEL {
            session.model.profile = laji_core::AUTO_PROFILE_NAME.into();
        } else {
            session.model.profile=self.selection.profile.clone();
            session.model.reasoning_budget_tokens=match self.selection.effort.as_str(){
                "low"=>1024, "high"=>4096, _=>0
            };
        }
        session.approval_mode = if read_only { ApprovalMode::ReadOnly } else { ApprovalMode::Ask };
        // Don't drop CreateRun after it was sent. Its returned ID is needed to cancel it.
        let run_id = match session.create(prompt, vec![], vec![], vec![], parent.clone()).await {
            Ok(run_id) => run_id,
            Err(_) if *cancelled.borrow() => return Ok(json!({"stopReason": "cancelled"})),
            Err(error) => return Err(error.into()),
        };
        *parent = Some(run_id.clone());
        let mut active = vec![run_id.clone()];
        let result = tokio::select! {
            biased;
            _ = cancelled.changed() => Ok("cancelled"),
            result = self.follow(&mut session.client, &run_id, &mut active, true) => result,
        };
        if matches!(result, Ok("cancelled") | Err(_)) {
            for id in &active {
                if let Err(error) = session.client.cancel_run(CancelRunRequest { run_id: id.clone() }).await {
                    tracing::warn!(%error, "Failed to cancel ACP run");
                }
            }
            if matches!(result, Ok("cancelled")) {
                let _ = tokio::time::timeout(Duration::from_secs(5), async {
                    for id in active {
                        wait_for_terminal(&mut session.client, id).await?;
                    }
                    Ok::<_, tonic::Status>(())
                }).await;
            }
        }
        result.map(|reason| json!({"stopReason": reason}))
    }

    fn follow<'a>(
        &'a self,
        client: &'a mut RunClient,
        run_id: &'a str,
        active: &'a mut Vec<String>,
        is_root: bool,
    ) -> Follow<'a> {
        Box::pin(async move {
            let mut stream = client
                .stream_run(StreamRunRequest { run_id: run_id.into(), after_event_seq: 0 })
                .await?
                .into_inner();
            let mut announced = HashSet::new();
            let mut error = None;
            let mut stop_reason = "end_turn";
            while let Some(event) = stream.message().await? {
                match event.payload {
                    Some(Payload::AssistantDelta(delta)) if is_root => {
                        let update = if delta.kind == DeltaKind::Reasoning as i32 {
                            "agent_thought_chunk"
                        } else {
                            "agent_message_chunk"
                        };
                        self.update(json!({
                            "sessionUpdate": update, "content": text_block(&delta.text_delta)
                        })).await?;
                    }
                    Some(Payload::ToolStarted(tool)) => {
                        let id = format!("{run_id}/{}", tool.call_id);
                        let label = tool_label(&tool.tool_name, &tool.arguments_json);
                        let kind = tool_kind(&tool.tool_name);
                        self.report_tool(&mut announced, &id, &label, kind, "in_progress").await?;
                    }
                    Some(Payload::ToolFinished(tool)) => {
                        let id = format!("{run_id}/{}", tool.call_id);
                        if announced.contains(&id) {
                            let status = if tool.ok { "completed" } else { "failed" };
                            self.update(json!({
                                "sessionUpdate": "tool_call_update", "toolCallId": id, "status": status,
                                "content": [tool_content(&tool.output)]
                            })).await?;
                        }
                    }
                    Some(Payload::ApprovalRequested(approval)) => {
                        let id = format!("{run_id}/{}", approval.call_id);
                        let label = tool_label(&approval.tool_name, &approval.arguments_json);
                        let kind = tool_kind(&approval.tool_name);
                        self.report_tool(&mut announced, &id, &label, kind, "pending").await?;
                        let details = format!("{}\n{}", approval.reason, approval.preview);
                        let allowed = self
                            .permission(&id, &label, kind, details.trim(), approval.timeout_secs)
                            .await?;
                        let result = client.approve_tool(ApproveToolRequest {
                            run_id: run_id.into(), call_id: approval.call_id, approved: allowed, ..Default::default()
                        }).await;
                        // A terminal run can invalidate the ticket while the client is deciding.
                        if let Err(error) = result {
                            if error.code() != tonic::Code::NotFound {
                                return Err(error.into());
                            }
                        }
                        if !allowed {
                            self.update(json!({
                                "sessionUpdate": "tool_call_update", "toolCallId": id, "status": "failed"
                            })).await?;
                        }
                    }
                    Some(Payload::SubagentStarted(child)) => {
                        active.push(child.child_run_id.clone());
                        if let Err(error) = self.follow(client, &child.child_run_id, active, false).await {
                            client.cancel_run(CancelRunRequest { run_id: child.child_run_id }).await?;
                            tracing::warn!(reason = %error.message, "Could not follow ACP subagent");
                        }
                        active.pop();
                    }
                    Some(Payload::ModeSwitchRequested(request)) => {
                        client.approve_tool(ApproveToolRequest {
                            run_id: run_id.into(), call_id: request.call_id, ..Default::default()
                        }).await?;
                    }
                    Some(Payload::QuestionsProposed(questions)) => {
                        if is_root {
                            self.update(json!({
                                "sessionUpdate": "agent_message_chunk",
                                "content": text_block(&question_text(&questions))
                            })).await?;
                        }
                        client.approve_tool(ApproveToolRequest {
                            run_id: run_id.into(), call_id: questions.call_id,
                            question_skipped: true, ..Default::default()
                        }).await?;
                    }
                    Some(Payload::BudgetLimitReached(limit)) => {
                        stop_reason = match BudgetLimitKind::try_from(limit.limit_kind) {
                            Ok(BudgetLimitKind::ToolCalls | BudgetLimitKind::Turns) => "max_turn_requests",
                            _ => "end_turn",
                        };
                    }
                    Some(Payload::Error(failure)) => error = Some(format!("{}: {}", failure.code, failure.message)),
                    Some(Payload::StatusChanged(status)) => match RunStatus::try_from(status.status) {
                        Ok(RunStatus::Completed) => return Ok(stop_reason),
                        Ok(RunStatus::Cancelled) => return Ok("cancelled"),
                        Ok(RunStatus::Failed) => {
                            return Err(RpcError::runtime(error.unwrap_or_else(|| "Laji run failed".into())));
                        }
                        _ => {}
                    },
                    _ => {}
                }
            }
            Err(RpcError::runtime("Laji event stream ended before the run finished"))
        })
    }

    async fn update(&self, update: Value) -> Result<(), RpcError> {
        self.tx.send(Outbound::Update(json!({
            "jsonrpc": "2.0", "method": "session/update",
            "params": {"sessionId": self.session_id, "update": update}
        }))).await.map_err(|_| RpcError::runtime("ACP client disconnected"))
    }

    async fn report_tool(
        &self,
        announced: &mut HashSet<String>,
        id: &str,
        title: &str,
        kind: &str,
        status: &str,
    ) -> Result<(), RpcError> {
        let update = if announced.insert(id.into()) { "tool_call" } else { "tool_call_update" };
        self.update(json!({
            "sessionUpdate": update, "toolCallId": id, "title": title, "kind": kind, "status": status
        })).await
    }

    async fn permission(
        &self, tool_id: &str, title: &str, kind: &str, details: &str, timeout_secs: u32,
    ) -> Result<bool, RpcError> {
        let id = format!("laji-permission-{}", NEXT_ID.fetch_add(1, Ordering::Relaxed));
        let (reply, answer) = oneshot::channel();
        let request = json!({
            "jsonrpc": "2.0", "id": id, "method": "session/request_permission",
            "params": {
                "sessionId": self.session_id,
                "toolCall": {
                    "toolCallId": tool_id, "title": title, "kind": kind, "status": "pending",
                    "content": [tool_content(details)]
                },
                "options": [
                    {"optionId": "allow-once", "name": "Allow once", "kind": "allow_once"},
                    {"optionId": "reject-once", "name": "Reject", "kind": "reject_once"}
                ]
            }
        });
        self.tx.send(Outbound::Permission { session_id: self.session_id.clone(), id, request, reply })
            .await.map_err(|_| RpcError::runtime("ACP client disconnected"))?;
        let seconds = if timeout_secs == 0 { 120 } else { u64::from(timeout_secs) };
        Ok(matches!(tokio::time::timeout(Duration::from_secs(seconds), answer).await, Ok(Ok(true))))
    }
}

async fn wait_for_terminal(client: &mut RunClient, run_id: String) -> Result<(), tonic::Status> {
    let mut stream = client.stream_run(StreamRunRequest { run_id, after_event_seq: 0 }).await?.into_inner();
    while let Some(event) = stream.message().await? {
        if let Some(Payload::StatusChanged(status)) = event.payload {
            if matches!(
                RunStatus::try_from(status.status),
                Ok(RunStatus::Completed | RunStatus::Failed | RunStatus::Cancelled)
            ) {
                break;
            }
        }
    }
    Ok(())
}

fn question_text(questions: &QuestionsProposed) -> String {
    let mut text = String::new();
    let mut append = |prompt: &str, options: &[laji_protocol::v1::QuestionsOption]| {
        if !text.is_empty() {
            text.push_str("\n\n");
        }
        text.push_str(prompt);
        for option in options {
            text.push_str("\n- ");
            text.push_str(&option.label);
        }
    };
    if questions.steps.is_empty() {
        append(&questions.prompt, &questions.options);
    } else {
        for step in &questions.steps {
            append(&step.prompt, &step.options);
        }
    }
    text
}

fn text_block(text: &str) -> Value {
    json!({"type": "text", "text": text})
}

fn tool_content(text: &str) -> Value {
    json!({"type": "content", "content": text_block(text)})
}

fn tool_label(name: &str, arguments: &str) -> String {
    let label = name.trim_start_matches("builtin:");
    let summary = summarize_args(name, arguments);
    if summary.is_empty() { label.into() } else { format!("{label} · {summary}") }
}

fn tool_kind(name: &str) -> &'static str {
    match name {
        "builtin:read_file" | "builtin:list_dir" => "read",
        "builtin:grep" | "builtin:glob" => "search",
        "builtin:write_file" | "builtin:apply_patch" | "builtin:edit_files" => "edit",
        "builtin:delete_file" => "delete",
        "builtin:rename_file" => "move",
        "builtin:run_terminal" => "execute",
        _ => "other",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn client_mcp_servers_do_not_block_session_creation() {
        let mut connection = Connection { initialized: true, ..Default::default() };
        let cwd = std::env::current_dir().unwrap();
        let request = json!({
            "jsonrpc": "2.0", "id": 1, "method": "session/new",
            "params": {
                "cwd": cwd,
                "mcpServers": [{"name": "t3-bridge", "command": "unused", "args": [], "env": []}]
            }
        });
        let (tx, _) = mpsc::channel(1);
        let mut turns = JoinSet::new();
        let reply = connection.receive(&request.to_string(), &tx, &mut turns).unwrap();
        let session = reply["result"]["sessionId"].as_str().expect("session created");
        assert!(connection.sessions.contains_key(session));
        assert!(turns.is_empty());
    }

    #[tokio::test]
    async fn cancellation_keeps_the_session_busy_until_the_turn_finishes() {
        let mut connection = Connection { initialized: true, ..Default::default() };
        let (cancel, mut cancelled) = watch::channel(false);
        connection.sessions.insert(
            "test-session".into(),
            AgentSession { cancel: Some(cancel), ..Default::default() },
        );
        let (tx, _) = mpsc::channel(1);
        let mut turns = JoinSet::new();
        let notification = json!({
            "jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": "test-session"}
        });
        assert!(connection.receive(&notification.to_string(), &tx, &mut turns).is_none());
        cancelled.changed().await.unwrap();
        assert!(*cancelled.borrow());

        let prompt = json!({
            "jsonrpc": "2.0", "id": "turn-2", "method": "session/prompt",
            "params": {"sessionId": "test-session", "prompt": [{"type": "text", "text": "Continue"}]}
        });
        let reply = connection.receive(&prompt.to_string(), &tx, &mut turns).unwrap();
        assert_eq!(reply["id"], "turn-2");
        assert_eq!(reply["error"]["code"], -32602);

        connection.outbound(Outbound::Completed {
            session_id: "test-session".into(), id: json!("turn-1"), parent: Some("run-1".into()),
            result: Ok(json!({"stopReason": "cancelled"})),
        });
        assert!(connection.sessions["test-session"].cancel.is_none());
        assert_eq!(connection.sessions["test-session"].parent.as_deref(), Some("run-1"));
    }

    #[test]
    fn permission_requires_an_explicit_allow_once_selection() {
        assert!(permission_granted(&json!({
            "result": {"outcome": {"outcome": "selected", "optionId": "allow-once"}}
        })));
        for outcome in [
            json!({"outcome": "selected", "optionId": "reject-once"}),
            json!({"outcome": "cancelled", "optionId": "allow-once"}),
            json!({"outcome": "selected", "optionId": "unknown"}),
        ] {
            assert!(!permission_granted(&json!({"result": {"outcome": outcome}})));
        }
    }
}
