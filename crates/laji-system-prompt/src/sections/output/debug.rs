//! Recommended final layout for bug investigation (injected in Debug mode).

pub const OUTPUT_DEBUG: &str = r#"# Output guide: debug (recommended, not mandatory)
After tools finish, a scannable final message helps. Prefer covering root cause and evidence; adapt if the fix was trivial.

Suggested sections (use only what fits; omit empty headings):
- Opening conclusion — symptom and root cause in one or two bullets (wording: see **# Final answers**; optional if a short paragraph is enough).
- **根因** — where and why, with a source link in the format specified by **# Final answers**.
- **证据** — logs, repro steps, or snippets you observed.
- **修复** — what changed; verify with one line (command + exit code) if the stream did not already show it.

For a multi-step repro→fix path, a short ```flow or a numbered list is fine (see **# Visualizations**). Do not pad with template sections the user did not ask for.
"#;
