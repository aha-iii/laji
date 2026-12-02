//! MCP HTTP OAuth 2.1 (authorization code + PKCE, RFC 9728/8414/8707).

mod callback;
mod discovery;
mod flow;
mod pkce;
mod store;

pub use flow::{
    bearer_configured, challenge_from_401, ensure_access_token, oauth_enabled_for_config,
};
pub use store::{delete_tokens, load_tokens};
