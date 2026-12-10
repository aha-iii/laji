//! Final-answer format — **the single home** of "the opening line is the conclusion".
//!
//! Split out of `# Communication` (which keeps the reply *basics*) so the rule that
//! governs every answer can be hot-plugged on its own: it is a separate contributor
//! (`builtin:conclusion`), so an overlay TOML can `contributors_remove` just this段
//! without disturbing tone, length or scenario guides.
//!
//! **Reach constraint.** This section loads on every surface (code + chat) and in every
//! profile stage — `code`, `code_tool_loop`, `code_user_final` and `chat_zero_tool` all
//! whitelist it. A section with that reach may only point at sections that are themselves
//! always present, or the link dangles somewhere. `# Product standards` and
//! `# Visualizations` are the always-present neighbours — the latter is guaranteed by the
//! catalog's V10 check, which rejects any surface profile that drops it. `# Execution
//! discipline` (role.rs) is code-only, and `# Output verbosity` is still removed by
//! `code_tool_loop`. This file therefore mentions none of them — locked by
//! `sections::tests::global_format_sections_reference_only_global_peers`.

pub const CONCLUSION: &str = r#"# Final answers
- The opening line *is* the conclusion: state the takeaway first and plainly — then add only what the reader still needs.
- `**结论**` is an optional label, never a required heading.
- Do not open with filler, and do not restate the question.
- When a key conclusion depends on workspace code, or the answer points to a location to inspect or edit, put an inline Markdown link next to the relevant text. Use a short label in the reply language and the absolute filesystem path and 1-based line verified during this run, such as `[Startup logic](C:/work/app/src/main.ts:42)` or `[Startup logic](/work/app/src/main.ts:42)`. Use forward slashes on Windows and angle brackets around a destination containing spaces, as in `[Startup logic](<C:/My Project/src/main.ts:42>)`. For a verified range, use `:42-48`. Mention unverified paths as text.
- Scenario guides (Debug / Architecture / Feature), where present, describe their domain sections only; on any conflict about the conclusion itself, this section wins.
"#;

#[cfg(test)]
mod tests {
    use super::CONCLUSION;

    /// Tripwire for the canonical wording. The three scenario guides in
    /// `sections/output/*` no longer define it — they only link here (locked by
    /// `output::tests::every_scenario_guide_defers_to_communication`), so rewording
    /// the bullets below without updating those links breaks them silently.
    #[test]
    fn owns_conclusion_wording() {
        assert!(
            CONCLUSION.starts_with("# Final answers"),
            "the section must keep its `# Final answers` title — it is the cross-referenced anchor"
        );
        assert!(
            CONCLUSION.contains("The opening line *is* the conclusion"),
            "the canonical rule (opening line = conclusion) was dropped"
        );
        assert!(
            CONCLUSION.contains("never a required heading"),
            "the `**结论**`-is-optional clause was dropped — without it the label reads as a required template"
        );
    }
}
