//! Laji ↔ mens0：**进程内**适配（外部客户端仍走 `mens0d` gRPC/MCP）。

mod convert;
mod inspect;
mod store;

pub use inspect::{list_episodes_for_session, SessionEpisodeRow};
pub use store::Mens0MemoryStore;
