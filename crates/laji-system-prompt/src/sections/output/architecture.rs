//! Recommended layout for architecture / design questions (keyword-triggered).

pub const OUTPUT_ARCHITECTURE: &str = r#"# Output guide: architecture / design (recommended, not mandatory)
When explaining structure or comparing options, keep every group crisp, scannable, and aligned with **# Final answers** (opening conclusion, neutral engineering tone, basename links, and Artifact offloading).

For extensive designs (> ~40 lines) when file writing is available, write the full spec to `.laji/artifacts/<topic>.md` (`executable: true` in front-matter when ready to execute) and do not re-summarize it in chat — leave only the clickable link and open decisions.

For shorter in-chat responses, use concise `###` headings (including the first group after the opening conclusion) and `- **Label:** ...` bullets:
- Opening conclusion — short recommendation up front (see **# Final answers**).
- `### 方案对比` — when two or more designs matter, compare them on shared dimensions (see **# Visualizations**).
- `### 推荐方案` — key layering, data flow, and why this option wins (see **# Visualizations**).
- `### 关键取舍` — tradeoffs and accepted costs in brief bullets.
- `### 待确认` — open decisions (with recommended defaults) or the first implementation step.

Keep any diagram small — carrier choice and the "is this worth drawing at all" gate live in **# Visualizations**.
"#;
