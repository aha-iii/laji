//! L2 读盘内容缓存：`(workspace, path, mtime, size, offset, limit)` 未变时复用
//! `builtin:read_file` 输出，避免同文件重复读盘（Context Plane V2 §3.5）。
//!
//! 与 L1 [`SessionToolCache`] 互补：L1 按会话 + 工具参数命中；L2 按文件元数据命中，
//! 跨 Run / 跨 session 共享（写类工具或 shell 成功后由调用方失效 workspace 桶）。

use std::collections::HashMap;
use std::path::Path;
use std::sync::RwLock;
use std::time::SystemTime;

use laji_core::{resolve_in_workspace, ToolInvocationResult};
use serde::Deserialize;

const READ_FILE: &str = "builtin:read_file";

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
struct ReadCacheKey {
    workspace: String,
    path: String,
    mtime_ms: i64,
    size: u64,
    offset: u32,
    limit: u32,
}

#[derive(Debug)]
pub struct ReadContentCache {
    entries: RwLock<HashMap<ReadCacheKey, ToolInvocationResult>>,
    enabled: bool,
    max_entries_per_workspace: usize,
}

impl ReadContentCache {
    pub fn new(enabled: bool, max_entries_per_workspace: usize) -> Self {
        Self {
            entries: RwLock::new(HashMap::new()),
            enabled,
            max_entries_per_workspace: max_entries_per_workspace.max(1),
        }
    }

    pub fn enabled(&self) -> bool {
        self.enabled
    }

    pub fn get(
        &self,
        workspace_key: &str,
        workspace: &Path,
        tool_name: &str,
        arguments_json: &str,
    ) -> Option<ToolInvocationResult> {
        if !self.enabled || tool_name != READ_FILE {
            return None;
        }
        let key = build_key(workspace_key, workspace, arguments_json).ok()?;
        self.entries.read().ok()?.get(&key).cloned()
    }

    pub fn put(
        &self,
        workspace_key: &str,
        workspace: &Path,
        tool_name: &str,
        arguments_json: &str,
        result: &ToolInvocationResult,
    ) {
        if !self.enabled || tool_name != READ_FILE || !result.ok {
            return;
        }
        let Ok(key) = build_key(workspace_key, workspace, arguments_json) else {
            return;
        };
        let Ok(mut map) = self.entries.write() else {
            return;
        };
        evict_workspace_if_needed(&mut map, &key.workspace, self.max_entries_per_workspace);
        map.insert(key, result.clone());
    }

    pub fn invalidate_workspace(&self, workspace_key: &str) {
        let Ok(mut map) = self.entries.write() else {
            return;
        };
        map.retain(|k, _| k.workspace != workspace_key);
    }
}

impl Default for ReadContentCache {
    fn default() -> Self {
        Self::new(true, 1024)
    }
}

#[derive(Deserialize)]
struct ReadArgs {
    path: String,
    #[serde(default)]
    offset: Option<u32>,
    #[serde(default)]
    limit: Option<u32>,
}

fn build_key(
    workspace_key: &str,
    workspace: &Path,
    arguments_json: &str,
) -> Result<ReadCacheKey, ()> {
    let args: ReadArgs = serde_json::from_str(arguments_json).map_err(|_| ())?;
    let path = resolve_in_workspace(workspace, &args.path).map_err(|_| ())?;
    let meta = std::fs::metadata(&path).map_err(|_| ())?;
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Ok(ReadCacheKey {
        workspace: workspace_key.to_string(),
        path: normalize_path(&path),
        mtime_ms,
        size: meta.len(),
        offset: args.offset.unwrap_or(1).max(1),
        limit: args.limit.unwrap_or(200).max(1),
    })
}

fn normalize_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn evict_workspace_if_needed(
    map: &mut HashMap<ReadCacheKey, ToolInvocationResult>,
    workspace: &str,
    cap: usize,
) {
    let ws_count = map.keys().filter(|k| k.workspace == workspace).count();
    if ws_count < cap {
        return;
    }
    if let Some(victim) = map.keys().find(|k| k.workspace == workspace).cloned() {
        map.remove(&victim);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn hits_when_file_unchanged() {
        let dir = tempdir().unwrap();
        let ws = dir.path();
        let f = ws.join("a.txt");
        fs::write(&f, "line1\nline2\n").unwrap();
        let cache = ReadContentCache::new(true, 64);
        let ws_key = ws.to_string_lossy().to_string();
        let args = r#"{"path":"a.txt"}"#;
        let result = ToolInvocationResult {
            ok: true,
            output: "1|line1\n2|line2".into(),
            output_bytes: 12,
        };
        cache.put(&ws_key, ws, READ_FILE, args, &result);
        let hit = cache.get(&ws_key, ws, READ_FILE, args).unwrap();
        assert_eq!(hit.output, result.output);
    }

    #[test]
    fn misses_after_content_change() {
        let dir = tempdir().unwrap();
        let ws = dir.path();
        let f = ws.join("a.txt");
        fs::write(&f, "version-one\n").unwrap();
        let cache = ReadContentCache::new(true, 64);
        let ws_key = ws.to_string_lossy().to_string();
        let args = r#"{"path":"a.txt"}"#;
        let result = ToolInvocationResult {
            ok: true,
            output: "old".into(),
            output_bytes: 3,
        };
        cache.put(&ws_key, ws, READ_FILE, args, &result);
        fs::write(&f, "version-two-longer\n").unwrap();
        assert!(cache.get(&ws_key, ws, READ_FILE, args).is_none());
    }
}
