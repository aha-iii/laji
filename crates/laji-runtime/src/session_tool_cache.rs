//! 会话缓存只复用有文件版本的 read_file。只读并不代表结果稳定，
//! 搜索、目录、MCP 和交互工具都需要重新执行。
//! 写入、终端或可能改变外部状态的 MCP 操作后清空当前会话缓存。

use std::collections::{HashMap, HashSet};
use std::sync::RwLock;

use laji_core::{ChatMessage, ToolInvocationResult, ToolKind, DEFAULT_READ_MAX_CHARS_PER_PATH};
use laji_tools::REMEMBER_TOOL;
use sha2::{Digest, Sha256};

use crate::read_content_cache::ReadVersion;
use crate::read_overlap::{ReadOverlapPlan, ReadOverlapTracker};

const RUN_TERMINAL: &str = "builtin:run_terminal";
const READ_FILE: &str = "builtin:read_file";

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
struct CacheKey {
    workspace: String,
    session_root: String,
    tool_name: String,
    args_hash: String,
    read_version: Option<ReadVersion>,
}

/// 进程内共享；[`RunDeps`](crate::RunDeps) 持有一份 `Arc`。
#[derive(Debug)]
pub struct SessionToolCache {
    entries: RwLock<HashMap<CacheKey, ToolInvocationResult>>,
    read_overlap: ReadOverlapTracker,
    prune_emits: RwLock<HashSet<(String, String, u32)>>,
    enabled: bool,
    max_entries_per_session: usize,
}

impl SessionToolCache {
    pub fn new(enabled: bool, max_entries_per_session: usize) -> Self {
        Self::with_read_budget(
            enabled,
            max_entries_per_session,
            DEFAULT_READ_MAX_CHARS_PER_PATH as u64,
        )
    }

    /// `read_max_chars`：本 session 每 path 的累计读入字符预算；`0` = 不熔断。
    pub fn with_read_budget(
        enabled: bool,
        max_entries_per_session: usize,
        read_max_chars: u64,
    ) -> Self {
        Self {
            entries: RwLock::new(HashMap::new()),
            read_overlap: ReadOverlapTracker::new(read_max_chars),
            prune_emits: RwLock::new(HashSet::new()),
            enabled,
            max_entries_per_session: max_entries_per_session.max(1),
        }
    }

    /// 同一 `(call_id, original_hash, chars_after)` 只发一次 prune 事件。
    pub fn should_emit_prune(&self, call_id: &str, original_hash: &str, chars_after: u32) -> bool {
        let key = (call_id.to_string(), original_hash.to_string(), chars_after);
        let Ok(mut set) = self.prune_emits.write() else {
            return true;
        };
        if set.contains(&key) {
            return false;
        }
        set.insert(key);
        true
    }

    pub fn read_overlap(&self) -> &ReadOverlapTracker {
        &self.read_overlap
    }

    pub fn enabled(&self) -> bool {
        self.enabled
    }

    pub fn get(
        &self,
        workspace: &str,
        session_root: &str,
        tool_name: &str,
        arguments_json: &str,
    ) -> Option<ToolInvocationResult> {
        if !self.enabled || tool_name != READ_FILE {
            return None;
        }
        let key = cache_key(workspace, session_root, tool_name, arguments_json);
        self.entries.read().ok()?.get(&key).cloned()
    }

    pub fn put(
        &self,
        workspace: &str,
        session_root: &str,
        tool_name: &str,
        arguments_json: &str,
        result: &ToolInvocationResult,
    ) {
        if !self.enabled || tool_name != READ_FILE || !result.ok {
            return;
        }
        let key = cache_key(workspace, session_root, tool_name, arguments_json);
        self.insert(key, result);
    }

    pub(crate) fn put_read(
        &self,
        workspace: &str,
        session_root: &str,
        arguments_json: &str,
        version: &ReadVersion,
        result: &ToolInvocationResult,
    ) {
        if self.enabled && result.ok {
            self.insert(
                CacheKey {
                    workspace: workspace.to_string(),
                    session_root: session_root.to_string(),
                    tool_name: READ_FILE.to_string(),
                    args_hash: args_digest(arguments_json),
                    read_version: Some(version.clone()),
                },
                result,
            );
        }
    }

    fn insert(&self, key: CacheKey, result: &ToolInvocationResult) {
        let Ok(mut map) = self.entries.write() else {
            return;
        };
        self.evict_session_if_needed(&mut map, &key.workspace, &key.session_root);
        map.insert(key, result.clone());
    }

    pub fn invalidate_session(&self, workspace: &str, session_root: &str) {
        let Ok(mut map) = self.entries.write() else {
            return;
        };
        map.retain(|k, _| k.workspace != workspace || k.session_root != session_root);
        drop(map);
        self.read_overlap
            .invalidate_session(workspace, session_root);
    }

    /// 重叠读拦截：subset 返回缓存；扩大 limit 返回 Extend 计划。
    pub fn plan_read_file_overlap(
        &self,
        workspace: &str,
        session_root: &str,
        arguments_json: &str,
    ) -> ReadOverlapPlan {
        self.read_overlap
            .plan_read(self, workspace, session_root, arguments_json)
    }

    pub fn record_read_file_overlap(
        &self,
        workspace: &str,
        session_root: &str,
        arguments_json: &str,
        output: &str,
    ) {
        self.read_overlap
            .record_read(workspace, session_root, arguments_json, output);
    }

    pub fn record_cite_coverage(
        &self,
        workspace: &str,
        session_root: &str,
        path: &str,
        start_line: u32,
        end_line: u32,
    ) {
        self.read_overlap
            .record_cite(workspace, session_root, path, start_line, end_line);
    }

    pub fn path_has_coverage(&self, workspace: &str, session_root: &str, path: &str) -> bool {
        self.read_overlap
            .path_has_coverage(workspace, session_root, path)
    }

    fn evict_session_if_needed(
        &self,
        map: &mut HashMap<CacheKey, ToolInvocationResult>,
        workspace: &str,
        session_root: &str,
    ) {
        let count = map
            .keys()
            .filter(|k| k.workspace == workspace && k.session_root == session_root)
            .count();
        if count < self.max_entries_per_session {
            return;
        }
        // 简单 FIFO：删掉该会话最早插入的一条（HashMap 迭代顺序稳定 enough for cap）。
        if let Some(victim) = map
            .keys()
            .find(|k| k.workspace == workspace && k.session_root == session_root)
            .cloned()
        {
            map.remove(&victim);
        }
    }
}

impl Default for SessionToolCache {
    fn default() -> Self {
        Self::new(true, 512)
    }
}

/// 解析会话根 run id：无 parent 时用本次 run；有 parent 则沿链向上。
pub fn resolve_session_root(
    store: &dyn laji_core::SessionStore,
    parent_run_id: Option<&str>,
    new_run_id: &str,
) -> laji_core::AgentResult<String> {
    match parent_run_id {
        None => Ok(new_run_id.to_string()),
        Some(pid) => {
            let mut id = pid.to_string();
            loop {
                let run = store.get_run(&id)?;
                match run.parent_run_id {
                    None => return Ok(id),
                    Some(p) => id = p,
                }
            }
        }
    }
}

pub fn is_session_cacheable(tool_name: &str, kind: ToolKind) -> bool {
    tool_name == READ_FILE && kind == ToolKind::ReadOnly
}

pub fn should_invalidate_session(tool_name: &str, kind: ToolKind, ok: bool) -> bool {
    // A failed external command may still have modified the workspace.
    (kind == ToolKind::Execute && (tool_name.starts_with("mcp:") || tool_name == RUN_TERMINAL))
        || (ok && (kind == ToolKind::Write || tool_name == REMEMBER_TOOL))
}

/// 从 assistant 消息里解析 tool call 的 name / arguments。
pub fn resolve_tool_call(messages: &[ChatMessage], call_id: &str) -> Option<(String, String)> {
    for m in messages {
        if let Some(tcs) = &m.tool_calls {
            for tc in tcs {
                if tc.id == call_id {
                    return Some((tc.name.clone(), tc.arguments_json.clone()));
                }
            }
        }
    }
    None
}

/// 剪枝后的历史内容不能用当前文件版本重新入缓存。
pub fn sync_pruned_tool_cache(
    cache: &SessionToolCache,
    tools: &laji_tools::ToolRegistry,
    workspace: &str,
    session_root: &str,
    messages: &[ChatMessage],
    pruned: &[crate::compaction::PrunedToolRecord],
) {
    for p in pruned {
        let Some((name, args)) = resolve_tool_call(messages, &p.call_id) else {
            continue;
        };
        let Some(kind) = tools.kind_of(&name) else {
            continue;
        };
        if !is_session_cacheable(&name, kind) {
            continue;
        }
        let key = cache_key(workspace, session_root, &name, &args);
        if let Ok(mut entries) = cache.entries.write() {
            entries.remove(&key);
        }
    }
}

fn cache_key(
    workspace: &str,
    session_root: &str,
    tool_name: &str,
    arguments_json: &str,
) -> CacheKey {
    CacheKey {
        workspace: workspace.to_string(),
        session_root: session_root.to_string(),
        tool_name: tool_name.to_string(),
        args_hash: args_digest(arguments_json),
        read_version: if tool_name == READ_FILE {
            ReadVersion::for_args(std::path::Path::new(workspace), arguments_json)
        } else {
            None
        },
    }
}

fn args_digest(arguments_json: &str) -> String {
    let normalized = serde_json::from_str::<serde_json::Value>(arguments_json)
        .map(|v| v.to_string())
        .unwrap_or_else(|_| arguments_json.to_owned());
    let mut h = Sha256::new();
    h.update(normalized.as_bytes());
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::SessionStore;
    use laji_store::SqliteStore;
    use std::sync::Arc;

    fn store() -> Arc<dyn SessionStore> {
        let s = Arc::new(SqliteStore::open_in_memory().unwrap());
        s.migrate().unwrap();
        s as Arc<dyn SessionStore>
    }

    #[test]
    fn replaced_file_invalidates_exact_and_overlapping_pages() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().canonicalize().unwrap();
        let root = ws.to_str().unwrap();
        let file = ws.join("page.txt");
        std::fs::write(&file, "hello\nworld\n").unwrap();
        let args = r#"{"path":"page.txt","offset":1,"limit":2}"#;
        let cache = SessionToolCache::default();
        let result = ToolInvocationResult {
            ok: true,
            output: "1|hello\n2|world".to_string(),
            output_bytes: 15,
        };
        cache.put(root, "s", READ_FILE, args, &result);
        cache.record_read_file_overlap(root, "s", args, &result.output);
        cache.record_cite_coverage(root, "cite", "page.txt", 1, 2);
        let subset = r#"{"path":"page.txt","offset":1,"limit":1}"#;
        assert!(cache.get(root, "s", READ_FILE, args).is_some());
        assert!(matches!(
            cache.plan_read_file_overlap(root, "s", subset),
            ReadOverlapPlan::Return(_)
        ));
        assert!(matches!(
            cache.plan_read_file_overlap(root, "cite", subset),
            ReadOverlapPlan::Return(_)
        ));
        let new = ws.join("replacement");
        std::fs::write(&new, "fresh\ntext!\n").unwrap();
        std::fs::rename(new, file).unwrap();
        assert!(cache.get(root, "s", READ_FILE, args).is_none());
        assert!(matches!(
            cache.plan_read_file_overlap(root, "cite", subset),
            ReadOverlapPlan::Proceed
        ));
        assert!(matches!(
            cache.plan_read_file_overlap(root, "s", subset),
            ReadOverlapPlan::Proceed
        ));
    }

    #[test]
    fn caches_file_reads_only_within_session() {
        let cache = SessionToolCache::new(true, 64);
        let ws = "/tmp/ws";
        let session = "run-root";
        let result = ToolInvocationResult {
            ok: true,
            output: "schema".into(),
            output_bytes: 6,
        };
        cache.put(
            ws,
            session,
            READ_FILE,
            r#"{"path":"x"}"#,
            &result,
        );
        let hit = cache.get(ws, session, READ_FILE, r#"{"path":"x"}"#);
        assert_eq!(hit.as_ref().map(|r| r.output.as_str()), Some("schema"));
        assert!(cache
            .get(ws, session, READ_FILE, r#"{"path":"y"}"#)
            .is_none());
        assert!(cache
            .get("/other", session, READ_FILE, r#"{"path":"x"}"#)
            .is_none());
        assert!(cache
            .get(ws, "other-session", READ_FILE, r#"{"path":"x"}"#)
            .is_none());
    }

    #[test]
    fn grep_cache_key_includes_max_results() {
        let a = args_digest(r#"{"pattern":"foo","path":"src","max_results":10}"#);
        let b = args_digest(r#"{"pattern":"foo","path":"src","max_results":99}"#);
        assert_ne!(a, b);
    }

    #[test]
    fn unversioned_search_results_and_actions_are_not_cacheable() {
        for tool in ["builtin:grep", "builtin:glob", "builtin:list_dir"] {
            assert!(!is_session_cacheable(tool, ToolKind::ReadOnly), "{tool}");
        }
        assert!(is_session_cacheable(READ_FILE, ToolKind::ReadOnly));
        assert!(!is_session_cacheable("mcp:s:add", ToolKind::Execute));
        assert!(should_invalidate_session(
            "mcp:s:add",
            ToolKind::Execute,
            true
        ));
    }

    #[test]
    fn prune_emit_once_per_call_hash() {
        let cache = SessionToolCache::new(true, 64);
        assert!(cache.should_emit_prune("c1", "hash-a", 10));
        assert!(!cache.should_emit_prune("c1", "hash-a", 10));
        assert!(cache.should_emit_prune("c1", "hash-a", 8));
    }

    #[test]
    fn invalidate_session_clears_bucket() {
        let cache = SessionToolCache::new(true, 64);
        let ws = "/w";
        let session = "s1";
        let result = ToolInvocationResult {
            ok: true,
            output: "ok".into(),
            output_bytes: 2,
        };
        cache.put(
            ws,
            session,
            "builtin:read_file",
            r#"{"path":"a.rs"}"#,
            &result,
        );
        cache.invalidate_session(ws, session);
        assert!(cache
            .get(ws, session, "builtin:read_file", r#"{"path":"a.rs"}"#)
            .is_none());
    }

    #[test]
    fn resolve_session_root_walks_parent_chain() {
        let store = store();
        use laji_core::{ApprovalMode, ModelConfig, RunBudget, RunKind, RunRecord, RunStatus};
        use std::path::PathBuf;
        let mk = |id: &str, parent: Option<&str>| RunRecord {
            run_id: id.into(),
            workspace_root: PathBuf::from("/w"),
            user_prompt: "p".into(),
            mode: 1,
            status: RunStatus::Completed,
            created_at_ms: 1,
            updated_at_ms: 1,
            budget: RunBudget::default(),
            model: ModelConfig::direct("openai_compatible", "test", ""),
            parent_run_id: parent.map(str::to_string),
            fork_from_run_id: None,
            approval_mode: ApprovalMode::Auto,
            kind: RunKind::Root,
            todos: vec![],
            preset: None,
            tool_surface: laji_core::ToolSurface::Code,
            expert: String::new(),
            schedule_job_id: None,
            sandbox_policy: laji_core::SandboxPolicy::Unspecified,
        };
        store.create_run(&mk("r1", None)).unwrap();
        store.create_run(&mk("r2", Some("r1"))).unwrap();
        store.create_run(&mk("r3", Some("r2"))).unwrap();
        assert_eq!(
            resolve_session_root(store.as_ref(), None, "r9").unwrap(),
            "r9"
        );
        assert_eq!(
            resolve_session_root(store.as_ref(), Some("r3"), "r4").unwrap(),
            "r1"
        );
    }
}
