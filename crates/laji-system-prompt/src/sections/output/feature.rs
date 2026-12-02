//! Recommended layout for feature / requirements / delivery summaries (keyword-triggered).

pub const OUTPUT_FEATURE: &str = r#"# Output guide: feature / requirements (recommended, not mandatory)
For specs or post-implementation wrap-ups, a compact delivery summary is enough.

Suggested overview — one short paragraph on scope and outcome (conclusion wording: see **# Final answers**).

Then bullets (only lines that apply):
- What changed
- Where — `paths` or modules
- Risks
- Next steps
- Open questions

Skip a separate **验证** block if the Activity Stream already showed tests or commands. Do not force **结论** first if a plain summary reads better.
"#;
