//! Mem0 式 conversation ingest：规则 / 可选 HTTP extract → retain + 图索引。

use std::collections::HashSet;

use mens0_config::MemorySection;
use mens0_contract::{
    IngestConversationReport, IngestConversationRequest, RetainSemanticRequest, WriteOutcome,
};
use mens0_core::{
    extract_facts_from_turns, turns_contain_remember_tool, Admission, AdmissionPolicy,
};
use mens0_ports::{BeliefArbitrator, MemoryRepository};

use crate::fact_extract::http_extract_facts;
use crate::write_pipeline::WritePipeline;

pub struct IngestPipeline<'a> {
    pub repo: &'a dyn MemoryRepository,
    pub config: &'a MemorySection,
    pub belief: &'a dyn BeliefArbitrator,
    pub http_client: &'a reqwest::blocking::Client,
}

impl IngestPipeline<'_> {
    pub fn ingest_conversation(
        &self,
        req: &IngestConversationRequest,
    ) -> mens0_contract::MemoryResult<IngestConversationReport> {
        let mut report = IngestConversationReport::default();
        if !self.config.extract_user_facts {
            return Ok(report);
        }
        if req.skip_if_remember_tool && turns_contain_remember_tool(&req.turns) {
            return Ok(report);
        }
        let retain_reqs = self.collect_retain_requests(req)?;
        report.facts_extracted = retain_reqs.len() as u32;
        // 内容准入：规则层放宽触发词后（「记得」「我喜欢」），问句 / 半句 / 运行噪声会一起被抽出来，
        // 必须在这里挡掉，否则 mens0 会把它们当 `user_said` 事实落库。口径见 `mens0_core::admission`。
        let admission = AdmissionPolicy::default();
        let write = WritePipeline {
            repo: self.repo,
            encode: self.config.encode_policy(),
            belief: self.belief,
        };
        for r in retain_reqs {
            if let Admission::Reject { rule, reason } = admission.evaluate_request(&r) {
                let content_preview: String = r.content.chars().take(80).collect();
                tracing::debug!(
                    workspace_id = %r.workspace_id,
                    rule,
                    reason = %reason,
                    content_preview,
                    "ingest candidate rejected by admission"
                );
                report.rejected += 1;
                continue;
            }
            match write.retain_semantic(&r)? {
                WriteOutcome::Appended { .. } => report.facts_written += 1,
                WriteOutcome::Duplicate { .. } => report.duplicates += 1,
                WriteOutcome::Rejected { .. } => report.rejected += 1,
                WriteOutcome::Deferred { .. } => report.rejected += 1,
                WriteOutcome::Conflict { .. } => report.rejected += 1,
            }
        }
        Ok(report)
    }

    fn collect_retain_requests(
        &self,
        req: &IngestConversationRequest,
    ) -> mens0_contract::MemoryResult<Vec<RetainSemanticRequest>> {
        let mode = self.config.extract_mode.to_ascii_lowercase();
        let mut out = Vec::new();
        if mode == "rules" || mode == "both" {
            out.extend(extract_facts_from_turns(&req.turns, &req.workspace_id));
        }
        if (mode == "http" || mode == "both") && !self.config.extract_http_url.trim().is_empty() {
            out.extend(http_extract_facts(
                self.http_client,
                self.config.extract_http_url.trim(),
                &req.turns,
                &req.workspace_id,
            ));
        }
        Ok(dedupe_retain_requests(out))
    }
}

fn dedupe_retain_requests(reqs: Vec<RetainSemanticRequest>) -> Vec<RetainSemanticRequest> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for r in reqs {
        let key = r.content.trim().to_ascii_lowercase();
        if key.is_empty() || !seen.insert(key) {
            continue;
        }
        out.push(r);
    }
    out
}
