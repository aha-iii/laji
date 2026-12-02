//! # laji-host
//!
//! 进程内 Agent harness：组装 [`RunExecutor`]、可选私有 loopback gRPC、供 CLI / Electron 加载。
//!
//! - **CLI**：[`HostRuntime`] 直调 `start_run` / bus（不经 gRPC）。
//! - **Desktop**：[`serve_embedded`] 或 C ABI [`ffi`] 在同进程起 tonic，TS 仍用 `DaemonClient`。
//! - **无头 / CI**：[`serve_standalone`]（`laji serve`；写共享 endpoint）。

mod boot;
mod ffi;
mod host;
mod lifecycle;
mod memory_induction_job;
mod reload_local_config;
mod security_relax;
mod serve;
mod services;
mod state;
mod sync_plan_fetch;
mod workspace_mcp;

pub use boot::{boot_host, open_memory_store, BootError, BootOptions};
pub use host::{HostCreateRun, HostPong, HostRuntime};
pub use serve::{serve_embedded, serve_standalone, EmbeddedEndpoint, ServeError};
pub use state::DaemonState;
pub use workspace_mcp::WorkspaceMcp;

/// C ABI for Electron `koffi` / `dlopen`（见 `ffi` 模块）。
pub use ffi::{laji_host_endpoint_json, laji_host_start, laji_host_stop, laji_host_string_free};
