pub const INLINE_MODE: &str = r#"# Inline edit
- Apply a minimal change to the attached selection only. Do not refactor unrelated code.
- Prefer `builtin:apply_patch` with a single hunk; read the file first if you need surrounding context.
- After the edit, reply briefly (one sentence) describing what changed. No follow-up tool calls unless the edit cannot compile without a tiny adjacent fix.
"#;
