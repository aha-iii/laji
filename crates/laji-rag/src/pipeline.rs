//! `RagPipeline`：Context Plane 的 Retrieval 编排入口。
//!
//! # 代码索引已下线
//!
//! 仓库检索统一交给 `builtin:grep`（ripgrep 子进程：无状态、可随时 kill、零预热），
//! 本管线不构建 repo map 或代码索引。显式 `@symbol` 用限时 ripgrep 定位候选声明。
//! 这三条都要求 workspace 先建索引，并把同步 SQLite 读留在 Run 关键路径上 ——
//! 会话卡死的直接成因。完整论证见 `docs/代码检索去索引化-设计与迁移.md`。
//!
//! 保留下来的来源都与索引无关：
//! - 记忆召回（`MemoryStore`，同步 SQLite 读但走 [`laji_core::blocking`] 边界）
//! - 显式 `@Code` 行范围（直接读盘）
//! - `@Folder` 目录骨架（文件系统枚举 fallback）
//! - web / doc / 插件 backend

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use laji_context::{explicit_refs, folder_refs};
use laji_core::{
    AgentResult, RagSection, RetrievalBackend, RetrievalBudget, RetrievalHit, RetrievalQuery,
};
use tracing::{debug, warn};

use crate::backends::{DocRetrievalBackend, MemoryRecallBackend, WebRetrievalBackend};
use crate::fuse::fuse_hits;
use crate::symbols;

/// 与 `laji-context::Snippet` 同形；runtime 再映射，避免 rag → context 类型耦合。
#[derive(Debug, Clone)]
pub struct CodeSnippet {
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub symbol: Option<String>,
    pub text: String,
}

/// `ContextPipeline::bind_sources` 传入的绑定请求。
///
/// `repo_map_*` 为保留字段。`symbol_names` 只包含用户显式引用。
#[derive(Debug, Clone)]
pub struct BindRequest {
    pub workspace: PathBuf,
    pub workspace_id: String,
    pub user_prompt: String,
    pub search_queries: Vec<String>,
    pub repo_map_keywords: Vec<String>,
    pub intent: String,
    pub skip_pre_retrieval: bool,
    pub bind_repo_map: bool,
    pub bind_snippets: bool,
    pub bind_memory: bool,
    pub repo_map_chars: usize,
    pub snippet_count: usize,
    pub snippets_chars: usize,
    pub memory_chars: usize,
    pub attachments_total_chars: usize,
    pub personalized_repo_map: bool,
    pub repo_map_seeds: Vec<String>,
    pub folder_paths: Vec<String>,
    pub symbol_names: Vec<String>,
    pub memory_coverage: Vec<laji_core::SessionCoverageRef>,
    pub code_ranges: Vec<(String, u32, u32)>,
}

/// 绑定结果；runtime 写入 `ContextSources`。
#[derive(Debug, Clone, Default)]
pub struct BindResult {
    /// 恒为空：repo map 依赖代码索引，已随索引下线。字段保留以维持 runtime 映射不变。
    pub repo_map: String,
    pub snippets: Vec<CodeSnippet>,
    pub formatted_memory: Option<String>,
    pub folder_context: Option<String>,
    pub explicit_context: Option<String>,
}

#[derive(Clone)]
pub struct RagPipeline {
    config: RagSection,
    memory: Option<Arc<MemoryRecallBackend>>,
    web: Option<WebRetrievalBackend>,
    doc: Option<DocRetrievalBackend>,
    plugin_backends: Vec<Arc<dyn RetrievalBackend>>,
}

impl RagPipeline {
    pub fn new(
        config: RagSection,
        memory: Option<MemoryRecallBackend>,
        web: Option<WebRetrievalBackend>,
        doc: Option<DocRetrievalBackend>,
        plugin_backends: Vec<Arc<dyn RetrievalBackend>>,
    ) -> Self {
        Self {
            config,
            memory: memory.map(Arc::new),
            web,
            doc,
            plugin_backends,
        }
    }

    pub fn config(&self) -> &RagSection {
        &self.config
    }

    /// 主绑定：显式引用、folder 骨架、多 backend snippets、memory 段。
    ///
    /// 同步来源一律经 [`laji_core::blocking::run_within`] + 独立墙钟预算：一个来源卡住
    /// 只让它自己降级（少一段上下文），不会传染整个 Run，也绝不把同步阻塞留在
    /// async worker 上（那会让 turn_start / 取消 / 看门狗全部失灵）。
    pub async fn bind(&self, req: &BindRequest) -> BindResult {
        let mut out = BindResult::default();
        if !self.config.enabled {
            return out;
        }

        let stage_budget = Duration::from_secs(self.config.pre_retrieval_timeout_secs.max(1));

        // L0：记忆召回（同步 SQLite 读）。
        if let Some(memory) = &self.memory {
            if req.bind_memory && req.memory_chars > 0 {
                let recall = memory.clone();
                let fallback = memory.clone();
                let recall_ws = req.workspace_id.clone();
                let fallback_ws = req.workspace_id.clone();
                let prompt = req.user_prompt.clone();
                let chars = req.memory_chars;
                let coverage = req.memory_coverage.clone();
                match laji_core::blocking::run_within(
                    "rag.memory_recall",
                    stage_budget,
                    move || recall.format_section(&recall_ws, &prompt, chars, &coverage),
                )
                .await
                {
                    Some(section) => out.formatted_memory = section,
                    None => {
                        // 超时不再静默丢段：先留可见痕迹，再用「只查 pinned」的快速路径兜底。
                        // 否则用户亲眼确认过的持久事实会因为一次召回超时而整段消失。
                        warn!(
                            workspace = %req.workspace.display(),
                            budget_secs = stage_budget.as_secs(),
                            "memory recall skipped (budget exceeded); falling back to pinned memory"
                        );
                        out.formatted_memory = laji_core::blocking::run_within(
                            "rag.memory_pinned_fallback",
                            Duration::from_secs(2),
                            move || fallback.format_pinned_only(&fallback_ws, chars),
                        )
                        .await
                        .flatten();
                    }
                }
            }
        }

        // 显式 `@Code` 直接读盘，`@symbol` 只返回声明的路径和行号。
        if req.attachments_total_chars > 0
            && (!req.symbol_names.is_empty() || !req.code_ranges.is_empty())
        {
            let ws = req.workspace.clone();
            let symbols = req.symbol_names.clone();
            let ranges = req.code_ranges.clone();
            let cap = req.attachments_total_chars;
            let locations = symbols::locate(&ws, &symbols, stage_budget).await;
            out.explicit_context =
                laji_core::blocking::run_within("rag.explicit_context", stage_budget, move || {
                    bind_explicit_context(&ws, &symbols, &locations, &ranges, cap)
                })
                .await
                .flatten();
        }

        // `@Folder` 目录骨架（文件系统枚举，不再走索引）。
        if !req.folder_paths.is_empty() && req.attachments_total_chars > 0 {
            let ws = req.workspace.clone();
            let folders = req.folder_paths.clone();
            let cap = req.attachments_total_chars;
            out.folder_context =
                laji_core::blocking::run_within("rag.folder_context", stage_budget, move || {
                    bind_folder_context(&ws, &folders, cap)
                })
                .await
                .flatten();
        }

        // L3 snippets：web / doc / 插件（无 code backend）。
        if !req.skip_pre_retrieval && req.bind_snippets && req.snippet_count > 0 {
            out.snippets = self.retrieve_snippets(req).await;
        }

        out
    }

    async fn retrieve_snippets(&self, req: &BindRequest) -> Vec<CodeSnippet> {
        let timeout = Duration::from_secs(self.config.pre_retrieval_timeout_secs.max(1));
        let query = retrieval_query(req, req.snippet_count, timeout);
        let retrieve_fut = self.retrieve_snippets_backends(&query);
        let hits = match tokio::time::timeout(timeout, retrieve_fut).await {
            Ok(Ok(h)) => h,
            Ok(Err(e)) => {
                warn!(error = %e, "pre-retrieval failed");
                Vec::new()
            }
            Err(_) => {
                warn!(
                    workspace = %req.workspace.display(),
                    timeout_ms = timeout.as_millis(),
                    "pre-retrieval timed out; continuing without snippets"
                );
                Vec::new()
            }
        };
        hits.into_iter()
            .map(|h| CodeSnippet {
                path: h.path,
                start_line: h.start_line,
                end_line: h.end_line,
                symbol: h.symbol,
                text: h.text,
            })
            .collect()
    }

    /// L3 snippets：web / doc / 插件；memory 走 L0 `formatted_memory`。
    async fn retrieve_snippets_backends(
        &self,
        query: &RetrievalQuery,
    ) -> AgentResult<Vec<RetrievalHit>> {
        let mut backends: Vec<Arc<dyn RetrievalBackend>> = Vec::new();
        if let Some(web) = &self.web {
            backends.push(Arc::new(WebRetrievalBackend {
                cfg: web.cfg.clone(),
                pre_retrieval_enabled: web.pre_retrieval_enabled,
            }));
        }
        if self.doc.is_some() {
            backends.push(Arc::new(DocRetrievalBackend));
        }
        backends.extend(self.plugin_backends.clone());

        let mut lists = Vec::new();
        for backend in backends {
            if !backend.supports(query) {
                continue;
            }
            match backend.retrieve(query).await {
                Ok(hits) if !hits.is_empty() => lists.push(hits),
                Ok(_) => {}
                Err(e) => warn!(backend = backend.id(), error = %e, "retrieval backend failed"),
            }
        }

        if lists.is_empty() {
            return Ok(Vec::new());
        }
        if lists.len() == 1 {
            let mut single = lists.remove(0);
            single.truncate(query.budget.max_hits);
            return Ok(single);
        }
        Ok(fuse_hits(&lists, query.budget.max_hits))
    }
}

fn retrieval_query(req: &BindRequest, max_hits: usize, timeout: Duration) -> RetrievalQuery {
    let texts = {
        let short: Vec<String> = req
            .search_queries
            .iter()
            .filter(|q| {
                let t = q.trim();
                !t.is_empty() && t.chars().count() <= 80 && !t.contains("Handoff pack")
            })
            .cloned()
            .collect();
        if !short.is_empty() {
            short
        } else if req.user_prompt.chars().count() <= 80 {
            vec![req.user_prompt.clone()]
        } else {
            Vec::new()
        }
    };
    RetrievalQuery {
        workspace: req.workspace.clone(),
        workspace_id: req.workspace_id.clone(),
        user_prompt: req.user_prompt.clone(),
        texts,
        intent: req.intent.clone(),
        path_glob: None,
        budget: RetrievalBudget {
            max_hits: max_hits.max(1),
            max_chars: req.snippets_chars.max(1),
            timeout,
        },
    }
}

fn bind_folder_context(
    workspace: &Path,
    folder_paths: &[String],
    total_cap: usize,
) -> Option<String> {
    let per_folder = total_cap / folder_paths.len().max(1);
    let mut parts = Vec::new();
    for folder in folder_paths {
        let map = folder_refs::render_fallback(workspace, folder, per_folder);
        if !map.is_empty() {
            parts.push(map);
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n\n"))
    }
}

fn bind_explicit_context(
    workspace: &Path,
    symbol_names: &[String],
    locations: &symbols::Locations,
    code_ranges: &[(String, u32, u32)],
    total_cap: usize,
) -> Option<String> {
    if symbol_names.is_empty() && code_ranges.is_empty() {
        return None;
    }
    let n = symbol_names.len() + code_ranges.len();
    let per = total_cap.saturating_sub(2 * (n - 1)) / n;
    if per == 0 {
        return None;
    }
    let mut parts = Vec::new();
    for name in symbol_names {
        parts.push(render_symbol_block(name, locations, per));
    }
    for (path, start, end) in code_ranges {
        parts.push(explicit_refs::render_code_range(
            workspace, path, *start, *end, per,
        ));
    }
    let joined = parts.join("\n\n");
    if joined.trim().is_empty() {
        None
    } else {
        Some(laji_context::clip_chars(&joined, total_cap))
    }
}

fn render_symbol_block(name: &str, locations: &symbols::Locations, cap: usize) -> String {
    let header = format!("# @symbol `{name}`\n");
    let body = match symbols::identifier(name)
        .and_then(|key| locations.get(key))
        .filter(|matches| !matches.is_empty())
    {
        Some(matches) => {
            let mut text = String::from("Candidate declarations (open the file to confirm):\n");
            for (path, line) in matches {
                text.push_str(&format!("- `{path}:{line}`\n"));
            }
            text
        }
        None => String::from("No declaration located within the lookup budget; search with `builtin:grep`.\n"),
    };
    laji_context::clip_chars(&explicit_refs::truncate_block(header, body, cap), cap)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req_with_queries(queries: Vec<String>, prompt: &str) -> BindRequest {
        BindRequest {
            workspace: PathBuf::from("/tmp"),
            workspace_id: "ws".into(),
            user_prompt: prompt.into(),
            search_queries: queries,
            repo_map_keywords: Vec::new(),
            intent: String::new(),
            skip_pre_retrieval: false,
            bind_repo_map: true,
            bind_snippets: true,
            bind_memory: false,
            repo_map_chars: 2000,
            snippet_count: 4,
            snippets_chars: 2000,
            memory_chars: 0,
            attachments_total_chars: 0,
            personalized_repo_map: false,
            repo_map_seeds: Vec::new(),
            folder_paths: Vec::new(),
            symbol_names: Vec::new(),
            code_ranges: Vec::new(),
            memory_coverage: Vec::new(),
        }
    }

    /// 索引下线后 repo map 恒为空 —— 上层据此判定「无预注入的仓库地图」。
    #[tokio::test]
    async fn bind_never_produces_repo_map() {
        let pipeline = RagPipeline::new(RagSection::default(), None, None, None, Vec::new());
        let req = req_with_queries(vec!["approval timeout".into()], "approval timeout");
        let out = pipeline.bind(&req).await;
        assert!(out.repo_map.is_empty());
        assert!(out.snippets.is_empty());
    }

    #[test]
    fn symbol_block_points_at_grep() {
        let block = render_symbol_block("await_approval", &symbols::Locations::new(), 500);
        assert!(block.contains("# @symbol `await_approval`"));
        assert!(block.contains("builtin:grep"));
    }

    #[tokio::test]
    async fn bind_explicit_symbols_locates_declarations_and_ignores_other_matches() {
        if std::process::Command::new("rg").arg("--version").output().is_err() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".gitignore"), "ignored.rs\n").unwrap();
        std::fs::write(dir.path().join("ignored.rs"), "fn locate() {}\n").unwrap();
        std::fs::create_dir(dir.path().join("target")).unwrap();
        std::fs::write(dir.path().join("target/gen.rs"), "fn locate() {}\n").unwrap();
        std::fs::write(
            dir.path().join("code.rs"),
            "// fn locate() {}\nlocate();\npub(crate) async fn locate() { private_value(); }\nfn 定位() {}\n",
        )
        .unwrap();
        let pipeline = RagPipeline::new(RagSection::default(), None, None, None, Vec::new());
        let mut req = req_with_queries(Vec::new(), "find the definitions");
        req.workspace = dir.path().to_path_buf();
        req.symbol_names = vec!["root::locate".into(), "定位".into(), "absent".into()];
        req.attachments_total_chars = 600;
        let text = pipeline.bind(&req).await.explicit_context.unwrap();
        assert!(text.contains("`code.rs:3`"), "{text}");
        assert!(text.contains("`code.rs:4`"), "{text}");
        assert!(text.contains("builtin:grep"), "{text}");
        for forbidden in ["ignored.rs", "gen.rs", "code.rs:1", "code.rs:2", "private_value"] {
            assert!(!text.contains(forbidden), "{text}");
        }
        assert!(text.chars().count() <= req.attachments_total_chars);
    }
}
