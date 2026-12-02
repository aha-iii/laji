//! workspace 级 MCP：`<workspace>/.laji/pet-mcp.json`。
//!
//! 引擎有两份**互不合并**的连接器清单（见 `proto/.../daemon.proto`
//! `ListMcpServersRequest` 的注释）：
//!
//! - 全局：`config.toml` 的 `[[mcp.servers]]`，agent 面的 Run 与空 `workspace_root`
//!   的状态 RPC 都看它；启动时由 `boot` 建 [`laji_mcp::McpHub`]。
//! - workspace：只有这里，按需建立、按 workspace 隔离。它的工具**不进全局
//!   [`laji_tools::ToolRegistry`]**，只并进那个 workspace 的宠物 Run 的工具快照，
//!   所以 agent 面的 Run 永远看不到桌宠家的连接器。
//!
//! 文件改动不必重启：每次取 hub 前比一下 mtime/大小，变了就 `sync_from_config`。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

use laji_core::{McpSection, McpServerConfig, Tool};
use laji_mcp::{load_workspace_mcp, McpError, McpHub, ServerStatus};
use tokio::sync::Mutex;

/// 一个 workspace 的连接器槽位。
struct Slot {
    hub: Arc<McpHub>,
    /// 装载时的文件戳；`None` = 当时文件不存在。
    stamp: Option<(SystemTime, u64)>,
}

/// 按 workspace 隔离的连接器注册表；由 `boot` 建一份，挂在 `DaemonState` 上。
pub struct WorkspaceMcp {
    /// `[security].trust_mcp_readonly`：与全局清单同一票否决权。
    trust_readonly: bool,
    slots: Mutex<HashMap<PathBuf, Slot>>,
}

/// `reload` 的返回：状态 + 工具名差异（完整名 `mcp:<server>:<tool>`）。
pub type ReloadOutcome = (ServerStatus, Vec<String>, Vec<String>);

impl WorkspaceMcp {
    pub fn new(trust_readonly: bool) -> Arc<Self> {
        Arc::new(Self {
            trust_readonly,
            slots: Mutex::new(HashMap::new()),
        })
    }

    /// 该 workspace 的清单文件路径。
    pub fn path_of(workspace: &Path) -> PathBuf {
        laji_mcp::workspace_mcp_path(workspace)
    }

    /// 这个 workspace 有没有配置过连接器（文件在不在）。
    pub fn configured(workspace: &Path) -> bool {
        Self::path_of(workspace).is_file()
    }

    /// 取该 workspace 的 hub，必要时按文件当前内容重建；没有清单 → `None`。
    async fn hub_for(&self, workspace: &Path) -> Option<Arc<McpHub>> {
        let path = Self::path_of(workspace);
        let stamp = file_stamp(&path);
        let mut slots = self.slots.lock().await;
        if stamp.is_none() {
            // 文件被删了：旧 hub 收掉，别让它继续跑着之前那几个 server。
            if let Some(slot) = slots.remove(workspace) {
                slot.hub.shutdown().await;
            }
            return None;
        }
        if let Some(slot) = slots.get(workspace) {
            if slot.stamp == stamp {
                return Some(slot.hub.clone());
            }
        }
        let configs = self.configs(workspace);
        match slots.get(workspace) {
            // 文件改过：槽位内增删改，已连上的同名同配置 server 不受影响。
            Some(slot) => {
                slot.hub.sync_from_config(&configs).await;
                let hub = slot.hub.clone();
                slots.insert(
                    workspace.to_path_buf(),
                    Slot {
                        hub: hub.clone(),
                        stamp,
                    },
                );
                Some(hub)
            }
            None => {
                let hub = McpHub::new(&configs);
                slots.insert(
                    workspace.to_path_buf(),
                    Slot {
                        hub: hub.clone(),
                        stamp,
                    },
                );
                drop(slots);
                // 按需连接在全局清单上是 click-to-connect；桌宠这边没人点按钮，
                // Run 一开始就得有工具，所以在后台把声明过的 server 直接连上。
                for name in configs.iter().map(|c| c.name.clone()).collect::<Vec<_>>() {
                    let hub = hub.clone();
                    tokio::spawn(async move {
                        if let Err(e) = hub.reload(&name, false).await {
                            tracing::debug!(server = %name, error = %e, "workspace mcp: 预连接失败");
                        }
                    });
                }
                Some(hub)
            }
        }
    }

    /// 读文件 → 合法条目（单条写坏只跳过那条）。
    fn configs(&self, workspace: &Path) -> Vec<McpServerConfig> {
        let mut servers = load_workspace_mcp(workspace);
        for s in &mut servers {
            // 「信任外部工具的只读自述」是全局一票否决，与 boot 里对全局清单的处理一致。
            s.trust_annotations = s.trust_annotations && self.trust_readonly;
        }
        let (valid, invalid) = McpSection { servers }.partition_valid();
        for (name, err) in invalid {
            tracing::warn!(server = %name, error = %err, "workspace mcp: 条目非法，已跳过");
        }
        valid
    }

    /// 该 workspace 的连接器运行态；没有清单 → 空表（与全局清单的语义一致）。
    pub async fn status(&self, workspace: &Path) -> Vec<ServerStatus> {
        match self.hub_for(workspace).await {
            Some(hub) => hub.status().await,
            None => Vec::new(),
        }
    }

    /// 重连并重新发现单个连接器。
    pub async fn reload(
        &self,
        workspace: &Path,
        server: &str,
        authorize: bool,
    ) -> Result<ReloadOutcome, McpError> {
        let hub = self
            .hub_for(workspace)
            .await
            .ok_or_else(|| McpError::Protocol(format!("unknown mcp server {server:?}")))?;
        hub.reload(server, authorize).await
    }

    /// OAuth 登出。
    pub async fn logout(&self, workspace: &Path, server: &str) -> Result<ServerStatus, McpError> {
        let hub = self
            .hub_for(workspace)
            .await
            .ok_or_else(|| McpError::Protocol(format!("unknown mcp server {server:?}")))?;
        hub.logout(server).await
    }

    /// 该 workspace 的全部连接器工具（`mcp:<server>:<tool>`）。
    pub async fn tools(&self, workspace: &Path) -> Vec<Arc<dyn Tool>> {
        match self.hub_for(workspace).await {
            Some(hub) => hub.tools().await,
            None => Vec::new(),
        }
    }

    /// 该 workspace 的工具，按 server 分组；`CreateRun` 用它往本次 Run 快照里换命名空间。
    pub async fn tools_by_server(&self, workspace: &Path) -> Vec<(String, Vec<Arc<dyn Tool>>)> {
        let Some(hub) = self.hub_for(workspace).await else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for name in hub.server_names().await {
            let tools = hub.tools_for(&name).await;
            if !tools.is_empty() {
                out.push((name, tools));
            }
        }
        out
    }
}

fn file_stamp(path: &Path) -> Option<(SystemTime, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    Some((meta.modified().ok()?, meta.len()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_workspace(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("laji-wsmcp-{name}-{}", std::process::id()));
        std::fs::create_dir_all(dir.join(".laji")).expect("mkdir");
        dir
    }

    fn write_manifest(dir: &Path, body: &str) {
        std::fs::write(dir.join(".laji").join("pet-mcp.json"), body).expect("write");
    }

    #[tokio::test]
    async fn no_manifest_means_no_connectors() {
        let dir = temp_workspace("empty");
        let reg = WorkspaceMcp::new(true);
        assert!(reg.status(&dir).await.is_empty());
        assert!(reg.tools(&dir).await.is_empty());
    }

    #[tokio::test]
    async fn invalid_entries_are_skipped_not_fatal() {
        let dir = temp_workspace("invalid");
        write_manifest(
            &dir,
            r#"{"mcpServers": {
                "bad name": {"command": "x"},
                "http-without-url": {"type": "http"},
                "no-command": {"args": ["a"]}
            }}"#,
        );
        let reg = WorkspaceMcp::new(true);
        let cfg = reg.configs(&dir);
        assert!(cfg.is_empty(), "全非法时应当一条不剩：{cfg:?}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn edits_are_picked_up_without_restart() {
        let dir = temp_workspace("edit");
        write_manifest(
            &dir,
            r#"{"mcpServers": {"gone": {"url": "https://a.test/mcp"}}}"#,
        );
        let reg = WorkspaceMcp::new(true);
        assert_eq!(reg.configs(&dir).len(), 1);
        write_manifest(
            &dir,
            r#"{"mcpServers": {"kept": {"url": "https://b.test/mcp"}}}"#,
        );
        let cfg = reg.configs(&dir);
        assert_eq!(cfg.len(), 1);
        assert_eq!(cfg[0].name, "kept");
        std::fs::remove_dir_all(&dir).ok();
    }
}
