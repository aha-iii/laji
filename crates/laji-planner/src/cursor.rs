//! Cursor Cloud Agents API v1：Plan 模式外包规划，Laji 本地执行续接 Run。

use async_trait::async_trait;
use laji_context::PLAN_HEADING;
use laji_core::{
    config::CursorCloudSection, AgentError, AgentResult, ExternalPlanRequest, ExternalPlanResponse,
    PlannerClient,
};
use tracing::info;

use laji_model::cursor_cloud::{create_run, resolve_api_key, stream_run_chunks, CursorStreamChunk};

const PLAN_ONLY_SUFFIX: &str = "\n\n---\n\
You are the planning phase for Laji (local executor). \
Use Cursor API/SDK in plan-only mode: do NOT execute agent operations (browse repo, edit files, run commands, push commits, or open pull requests). \
Your final reply MUST include a markdown section starting with `## Plan` listing concrete steps \
for the local agent to execute. Do not include preamble after the plan section.";

const PLAN_NO_REPO_SUFFIX: &str = "\n\n---\n\
You are the planning phase for Laji (local executor). \
Use Cursor API/SDK in plan-only mode: do NOT execute agent operations. \
You have NO git repository checkout — plan ONLY from the Laji context briefing above. \
Do NOT assume you can browse files on disk or GitHub. \
Do NOT push commits or open pull requests. \
Your final reply MUST include a markdown section starting with `## Plan` listing concrete steps \
for the local agent to execute.";

#[derive(Debug, Clone)]
pub struct CursorCloudPlanner {
    cfg: CursorCloudSection,
    http: reqwest::Client,
}

impl CursorCloudPlanner {
    pub fn new(cfg: CursorCloudSection) -> Self {
        Self {
            cfg,
            http: laji_model::cursor_cloud::default_http_client(),
        }
    }

    fn build_prompt(&self, req: &ExternalPlanRequest) -> String {
        let suffix = if self.cfg.repo_url.trim().is_empty() {
            PLAN_NO_REPO_SUFFIX
        } else {
            PLAN_ONLY_SUFFIX
        };
        format!(
            "# Task\n{}\n\n# Laji context (read-only briefing)\n{}\n\n# Workspace (local)\n{}\n{suffix}",
            req.task.trim(),
            req.context_document.trim(),
            req.workspace_root.trim(),
        )
    }
}

#[async_trait]
impl PlannerClient for CursorCloudPlanner {
    fn backend_name(&self) -> &'static str {
        "cursor"
    }

    fn handles_externally(&self) -> bool {
        true
    }

    async fn generate_plan(&self, req: &ExternalPlanRequest) -> AgentResult<ExternalPlanResponse> {
        let key = resolve_api_key(&self.cfg, "")?;
        let prompt_text = self.build_prompt(req);
        let created = create_run(
            &self.http,
            &self.cfg,
            &key,
            &self.cfg.model_id,
            &self.cfg.api_base,
            &prompt_text,
        )
        .await?;

        let agent_id = created.agent_id.clone();
        let run_id = created.run_id.clone();
        let timeout = req.wall_timeout.max(std::time::Duration::from_secs(60));
        let final_text = tokio::time::timeout(timeout, async {
            let chunks = stream_run_chunks(&self.http, &created.stream_url, &key).await?;
            let text = chunks
                .into_iter()
                .find_map(|c| match c {
                    CursorStreamChunk::Finished { text } => Some(text),
                    _ => None,
                })
                .ok_or_else(|| AgentError::Model("cursor planner: stream missing result".into()))?;
            Ok::<String, AgentError>(text)
        })
        .await
        .map_err(|_| AgentError::Model("cursor planner: stream timed out".into()))??;

        let plan_markdown = normalize_plan_markdown(&final_text);
        info!(
            agent_id = %agent_id,
            run_id = %run_id,
            plan_chars = plan_markdown.len(),
            "cursor planner: run finished"
        );

        Ok(ExternalPlanResponse {
            plan_markdown: plan_markdown.clone(),
            planner_backend: "cursor".into(),
            external_agent_id: agent_id,
            external_run_id: run_id,
        })
    }
}

fn normalize_plan_markdown(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.contains(PLAN_HEADING) {
        return trimmed.to_string();
    }
    format!("{PLAN_HEADING}\n{trimmed}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_adds_plan_heading() {
        assert!(normalize_plan_markdown("1. step").starts_with(PLAN_HEADING));
        assert!(normalize_plan_markdown("## Plan\n1. x").starts_with("## Plan"));
    }
}
