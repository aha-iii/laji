//! 澄清问答（`ask_questions`）的审批流。

use std::time::Instant;

use laji_core::{AgentResult, ModelToolCall, ToolInvocationResult};
use laji_protocol::v1::run_event::Payload;
use laji_protocol::v1::{
    QuestionStep, QuestionsOption, QuestionsProposed, QuestionsResolved,
    RunStatus as ProtoRunStatus,
};
use laji_tools::ASK_QUESTIONS_TOOL;
use serde::Deserialize;

use crate::control::Decision;
use crate::events::RunEventWriter;
use crate::RunDeps;
use laji_core::RunStatus;

/// One wizard page in `ask_questions`.
#[derive(Debug, Clone)]
pub struct AskQuestionStepArgs {
    pub prompt: String,
    pub options: Vec<(String, String)>,
    pub allow_custom: bool,
    pub custom_option_id: String,
    pub multi_select: bool,
}

/// `ask_questions` 解析结果。
#[derive(Debug, Clone)]
pub struct AskQuestionsArgs {
    pub prompt: String,
    pub options: Vec<(String, String)>,
    pub allow_custom: bool,
    pub custom_option_id: String,
    /// 该题允许勾选多个选项（答案用「、」拼接回传）。
    pub multi_select: bool,
    /// Non-empty when the tool call uses multi-step `steps[]`.
    pub steps: Vec<AskQuestionStepArgs>,
}

fn parse_question_options(arr: &[serde_json::Value]) -> Vec<(String, String)> {
    arr.iter()
        .filter_map(|o| {
            let id = o.get("id")?.as_str()?.trim().to_string();
            let label = o.get("label")?.as_str()?.trim().to_string();
            if id.is_empty() || label.is_empty() {
                None
            } else {
                Some((id, label))
            }
        })
        .collect()
}

fn parse_question_step(v: &serde_json::Value) -> Option<AskQuestionStepArgs> {
    let prompt = v.get("prompt")?.as_str()?.trim().to_string();
    if prompt.is_empty() {
        return None;
    }
    let options = v
        .get("options")
        .and_then(|x| x.as_array())
        .map(|arr| parse_question_options(arr))
        .unwrap_or_default();
    if options.is_empty() {
        return None;
    }
    Some(AskQuestionStepArgs {
        prompt,
        options,
        allow_custom: v
            .get("allow_custom")
            .and_then(|x| x.as_bool())
            .unwrap_or(true),
        custom_option_id: v
            .get("custom_option_id")
            .and_then(|x| x.as_str())
            .unwrap_or("other")
            .trim()
            .to_string(),
        multi_select: v
            .get("multi_select")
            .and_then(|x| x.as_bool())
            .unwrap_or(false),
    })
}

/// Parse the first JSON value; ignore trailing commentary some models append after `}`.
fn parse_tool_args_value(json: &str, tool: &str) -> AgentResult<serde_json::Value> {
    let trimmed = json.trim();
    if trimmed.is_empty() {
        return Err(laji_core::AgentError::Tool(format!(
            "invalid {tool} arguments: empty payload"
        )));
    }
    let mut de = serde_json::Deserializer::from_str(trimmed);
    serde_json::Value::deserialize(&mut de)
        .map_err(|e| laji_core::AgentError::Tool(format!("invalid {tool} arguments: {e}")))
}

pub fn parse_ask_questions_args(json: &str) -> AgentResult<AskQuestionsArgs> {
    let v = parse_tool_args_value(json, "ask_questions")?;

    let steps: Vec<AskQuestionStepArgs> = v
        .get("steps")
        .and_then(|x| x.as_array())
        .map(|arr| arr.iter().filter_map(parse_question_step).collect())
        .unwrap_or_default();

    if !steps.is_empty() {
        let first = &steps[0];
        return Ok(AskQuestionsArgs {
            prompt: first.prompt.clone(),
            options: first.options.clone(),
            allow_custom: first.allow_custom,
            custom_option_id: first.custom_option_id.clone(),
            multi_select: first.multi_select,
            steps,
        });
    }

    let prompt = v
        .get("prompt")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if prompt.is_empty() {
        return Err(laji_core::AgentError::Tool(
            "ask_questions requires non-empty prompt or steps".into(),
        ));
    }
    let options = v
        .get("options")
        .and_then(|x| x.as_array())
        .map(|arr| parse_question_options(arr))
        .unwrap_or_default();
    if options.is_empty() {
        return Err(laji_core::AgentError::Tool(
            "ask_questions requires at least one option".into(),
        ));
    }
    let allow_custom = v
        .get("allow_custom")
        .and_then(|x| x.as_bool())
        .unwrap_or(true);
    let custom_option_id = v
        .get("custom_option_id")
        .and_then(|x| x.as_str())
        .unwrap_or("other")
        .trim()
        .to_string();
    let multi_select = v
        .get("multi_select")
        .and_then(|x| x.as_bool())
        .unwrap_or(false);
    Ok(AskQuestionsArgs {
        prompt,
        options,
        allow_custom,
        custom_option_id,
        multi_select,
        steps: vec![],
    })
}

fn ok(msg: &str) -> ToolInvocationResult {
    laji_tools::ok_output(msg.to_string())
}

fn denied(msg: &str) -> ToolInvocationResult {
    laji_tools::err_output(msg.to_string())
}

async fn await_user_decision(
    run_id: &str,
    call_id: &str,
    deadline: Instant,
    deps: &RunDeps,
    writer: &mut RunEventWriter,
) -> AgentResult<Decision> {
    let ticket = deps.control.approvals.register(run_id, call_id).await;
    deps.store
        .update_run_status(run_id, RunStatus::AwaitingApproval)?;
    writer.status(ProtoRunStatus::AwaitingApproval).await?;

    let mut cancel_rx = deps.control.cancel.watch(run_id).await;
    let cancelled = async {
        match cancel_rx.as_mut() {
            Some(rx) => {
                while !*rx.borrow() {
                    if rx.changed().await.is_err() {
                        break;
                    }
                }
            }
            None => std::future::pending::<()>().await,
        }
    };

    let decision = tokio::select! {
        d = ticket.decision() => d.unwrap_or(Decision::Deny),
        _ = cancelled => {
            deps.control.approvals.forget(run_id, call_id).await;
            Decision::Deny
        }
        _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
            deps.control.approvals.forget(run_id, call_id).await;
            Decision::Deny
        }
    };

    deps.store.update_run_status(run_id, RunStatus::Executing)?;
    writer.status(ProtoRunStatus::Executing).await?;
    Ok(decision)
}

/// 处理 `builtin:ask_questions`：发事件、等用户作答，回灌答案给模型。
pub async fn handle_ask_questions(
    run_id: &str,
    tc: &ModelToolCall,
    deadline: Instant,
    deps: &RunDeps,
    writer: &mut RunEventWriter,
) -> AgentResult<ToolInvocationResult> {
    let args = parse_ask_questions_args(&tc.arguments_json)?;
    let proto_steps: Vec<QuestionStep> = args
        .steps
        .iter()
        .map(|s| QuestionStep {
            prompt: s.prompt.clone(),
            options: s
                .options
                .iter()
                .map(|(id, label)| QuestionsOption {
                    id: id.clone(),
                    label: label.clone(),
                })
                .collect(),
            allow_custom: s.allow_custom,
            custom_option_id: s.custom_option_id.clone(),
            multi_select: s.multi_select,
        })
        .collect();
    writer
        .emit(Payload::QuestionsProposed(QuestionsProposed {
            call_id: tc.id.clone(),
            prompt: args.prompt.clone(),
            options: args
                .options
                .iter()
                .map(|(id, label)| QuestionsOption {
                    id: id.clone(),
                    label: label.clone(),
                })
                .collect(),
            allow_custom: args.allow_custom,
            custom_option_id: args.custom_option_id.clone(),
            steps: proto_steps,
            multi_select: args.multi_select,
        }))
        .await?;

    let decision = await_user_decision(run_id, &tc.id, deadline, deps, writer).await?;

    let (skipped, answer) = match decision {
        Decision::QuestionAnswer { answer, skipped } => (skipped, answer),
        Decision::Deny => (true, String::new()),
        _ => (true, String::new()),
    };

    writer
        .emit(Payload::QuestionsResolved(QuestionsResolved {
            call_id: tc.id.clone(),
            skipped,
            answer: answer.clone(),
        }))
        .await?;

    if skipped {
        Ok(denied(
            "User skipped the question. Proceed with reasonable assumptions or ask differently.",
        ))
    } else {
        Ok(ok(&format!("User answered: {answer}")))
    }
}

pub fn is_mode_flow_tool(name: &str) -> bool {
    name == ASK_QUESTIONS_TOOL
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_ask_questions_legacy_single_step() {
        let args = parse_ask_questions_args(
            r#"{"prompt":"Pick one","options":[{"id":"a","label":"Alpha"}]}"#,
        )
        .expect("legacy args");
        assert_eq!(args.prompt, "Pick one");
        assert_eq!(args.options.len(), 1);
        assert!(args.steps.is_empty());
    }

    #[test]
    fn parse_ask_questions_multi_step() {
        let args = parse_ask_questions_args(
            r#"{"steps":[
                {"prompt":"Q1","options":[{"id":"a","label":"A"}]},
                {"prompt":"Q2","options":[{"id":"b","label":"B"}],"allow_custom":false}
            ]}"#,
        )
        .expect("multi-step args");
        assert_eq!(args.steps.len(), 2);
        assert_eq!(args.prompt, "Q1");
        assert_eq!(args.steps[1].prompt, "Q2");
        assert!(!args.steps[1].allow_custom);
    }

    #[test]
    fn parse_ask_questions_ignores_trailing_text() {
        let args = parse_ask_questions_args(
            r#"{"prompt":"Pick one","options":[{"id":"a","label":"Alpha"}]} extra model commentary"#,
        )
        .expect("trailing text should not fail parse");
        assert_eq!(args.prompt, "Pick one");
    }
}
