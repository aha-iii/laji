pub const META: &str = r#"# Clarifying & Plan (meta tools)
- `builtin:ask_questions`: ask the user with fixed options (1–3 steps; use `steps` for a multi-page wizard). The UI only renders the Questions card from this tool — never ask clarifying questions in plain assistant text or inside `## Plan` markdown.
- When the user asks you to ask preferences / clarify before planning, call `builtin:ask_questions` first with concrete options (budget, dates, style, constraints, etc.). Finish clarification before writing `## Plan`.
- These meta tools apply to off-repo topics too (travel, product choices, etc.) — they do not require repository investigation.
"#;
