//! Recommended layout for feature / requirements / delivery summaries (keyword-triggered).

pub const OUTPUT_FEATURE: &str = r#"# Output guide: feature / requirements (recommended, not mandatory)
For specs, requirement breakdowns, or post-implementation wrap-ups, keep the structure crisp and aligned with **# Final answers** (opening conclusion, neutral engineering tone, basename links, and Artifact offloading).

For extensive PRDs, requirement breakdowns, or multi-step specs (> ~40 lines) when file writing is available, write the document to `.laji/artifacts/<topic>.md` (`executable: true` when ready to execute) and do not re-summarize it in chat — leave only the clickable link and open decisions.

For compact in-chat specs or delivery summaries, use concise `###` headings (including the first group after the opening conclusion) and `- **Label:** ...` bullets:
- Opening conclusion — scope and outcome in 1–2 sentences (see **# Final answers**).
- `### 改动内容` — what changed or core feature modules (one bullet per item).
- `### 涉及位置` — key `paths` / modules with basename links per **# Final answers**.
- `### 风险与边界` — edge cases, compatibility, or non-goals (omit if none).
- `### 验证与待确认` — separate brief bullets for **验证结果** and **待确认** (open questions with recommended defaults).

Do not pad with empty sections the user did not ask for.
"#;
