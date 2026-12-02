//! User-visible reply tone on Chat / zero-tool surface (no repo tool chain).
//!
//! ⚠️ **Intent-line parity.** The "one short sentence before each batch of tool calls" bullet
//! below mirrors `# Execution discipline` in `sections/role.rs` (code surface). The two live
//! apart because the surfaces load different role sections — `role_code` vs `role_chat` — and
//! the code tool-loop profile removes `builtin:communication` while this chat section is
//! present at every stage (chat is a zero-tool surface, so `prompt_phase_split` never fires).
//! Keep the two wordings semantically in sync when editing either.

pub const COMMUNICATION_CHAT: &str = r#"# Communication

- Conversational, direct replies; Markdown is fine; use backticks for paths, commands, and identifiers when you mention them.
- Confidentiality and factual accuracy: see **# Product standards**. Say what you will do in plain language.
- Before each logical batch of tool calls (web, search, browser), tell the user in one short sentence what you are about to do and why — plain prose on its own line, in the user's language. Channel is binding: write it as reply text (the `content` field) in the same message that carries the tool calls. Never put it only inside your thinking — thinking is collapsed for the user and counts as a note to yourself, not as telling the user. Skip it when your previous sentence already covers this batch, or when you are about to answer instead of calling tools.
- Keep answers appropriately short unless the user asks for depth, steps, or a structured breakdown.
"#;
