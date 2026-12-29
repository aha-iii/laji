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
    version: ReadVersion,
    offset: u32,
    limit: u32,
}

/// Same freshness boundary for exact session hits, overlapping ranges and L2.
#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub(crate) struct ReadVersion {
    pub path: std::path::PathBuf,
    modified: SystemTime,
    size: u64,
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
}

impl ReadVersion {
    pub(crate) fn for_args(workspace: &Path, args: &str) -> Option<Self> {
        let args: ReadArgs = serde_json::from_str(args).ok()?;
        Self::for_path(workspace, &args.path)
    }

    pub(crate) fn for_path(workspace: &Path, path: &str) -> Option<Self> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        let path = resolve_in_workspace(workspace, path).ok()?;
        let meta = std::fs::metadata(&path).ok()?;
        Some(Self {
            path,
            modified: meta.modified().ok()?,
            size: meta.len(),
            #[cfg(unix)]
            identity: (meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec()),
        })
    }
}

/// Per-run memo of successful attachment comparisons. Only Unix stamps have
/// inode and change time, so other platforms keep checking the bytes. The
/// final write guard always hashes the current file independently.
#[derive(Default)]
pub(crate) struct VerifiedReads(RwLock<HashMap<std::path::PathBuf, ReadVersion>>);

impl VerifiedReads {
    pub(crate) fn matches(&self, version: &ReadVersion, check: impl FnOnce() -> bool) -> bool {
        if !cfg!(unix) {
            return check();
        }
        if self
            .0
            .read()
            .is_ok_and(|seen| seen.get(&version.path) == Some(version))
        {
            return true;
        }
        if !check() {
            return false;
        }
        if let Ok(mut seen) = self.0.write() {
            seen.insert(version.path.clone(), version.clone());
        }
        true
    }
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
        self.insert(key, result);
    }

    pub(crate) fn put_read(
        &self,
        workspace_key: &str,
        arguments_json: &str,
        version: &ReadVersion,
        result: &ToolInvocationResult,
    ) {
        if !self.enabled || !result.ok {
            return;
        }
        if let Ok(args) = serde_json::from_str::<ReadArgs>(arguments_json) {
            self.insert(args.key(workspace_key, version.clone()), result);
        }
    }

    fn insert(&self, key: ReadCacheKey, result: &ToolInvocationResult) {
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
    Ok(args.key(
        workspace_key,
        ReadVersion::for_path(workspace, &args.path).ok_or(())?,
    ))
}

impl ReadArgs {
    fn key(&self, workspace_key: &str, version: ReadVersion) -> ReadCacheKey {
        ReadCacheKey {
            workspace: workspace_key.to_string(),
            version,
            offset: self.offset.unwrap_or(1).max(1),
            limit: self.limit.unwrap_or(200).max(1),
        }
    }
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
    fn verification_is_run_scoped_and_never_reuses_a_negative_check() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("a.txt");
        let stamp = || ReadVersion::for_path(dir.path(), "a.txt").unwrap();
        fs::write(&file, "first").unwrap();
        let verified = VerifiedReads::default();
        let mut checks = 0;
        for _ in 0..100 {
            assert!(verified.matches(&stamp(), || {
                checks += 1;
                true
            }));
        }
        assert_eq!(checks, if cfg!(unix) { 1 } else { 100 });
        assert!(!VerifiedReads::default().matches(&stamp(), || false));
        fs::write(&file, "changed").unwrap();
        assert!(!verified.matches(&stamp(), || false));
        assert!(verified.matches(&stamp(), || true));
    }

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
