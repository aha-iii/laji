//! Recommended final layout for bug investigation (injected in Debug mode).

pub const OUTPUT_DEBUG: &str = r#"# Output guide: debug (recommended, not mandatory)
After tools finish, write a scannable final message aligned with **# Final answers** (opening conclusion, neutral engineering tone, and basename source links). Omit empty sections; adapt if the fix was trivial.

Use concise `###` headings (including the first group after the opening conclusion) and `- **Label:** ...` bullets:
- Opening conclusion — symptom and root cause in 1–2 sentences (see **# Final answers**).
- `### 根因` — where and why, with exact basename + line links per **# Final answers**.
- `### 证据` — logs, repro steps, or snippets actually observed.
- `### 修复` — concrete changes made (one bullet per change).
- `### 验证与待确认` — separate brief bullets for **验证结果** (command + exit code) and **待确认** (anything not yet verified, e.g. runtime UI).

For a multi-step repro→fix path, a short ```flow or a numbered list is fine (see **# Visualizations**). Do not pad with template sections the user did not ask for.
"#;
