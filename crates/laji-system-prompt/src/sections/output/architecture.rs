//! Recommended layout for architecture / design questions (keyword-triggered).

pub const OUTPUT_ARCHITECTURE: &str = r#"# Output guide: architecture / design (recommended, not mandatory)
When explaining structure or comparing options, prefer clarity over a fixed skeleton.

Suggested shape (pick what applies):
- Short recommendation up front — the opening line *is* the conclusion (wording: see **# Final answers**).
- **方案对比** — when two or more designs matter, compare them on shared dimensions (format: see **# Visualizations**).
- **推荐方案** — why this one; show the layering rather than describing it (format: see **# Visualizations**).
- **关键取舍** — tradeoffs and accepted costs (brief bullets).
- **下一步** — open questions or first implementation step.

Keep any diagram small — carrier choice and the "is this worth drawing at all" gate both live in **# Visualizations**.
"#;
