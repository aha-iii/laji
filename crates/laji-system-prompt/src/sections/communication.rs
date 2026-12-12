//! Reply *basics* on the Code surface — tone, formatting and citation shape. The conclusion
//! format itself lives in [`super::CONCLUSION`]; length in [`super::verbosity`]; scenario
//! layouts in [`super::output`].

pub const COMMUNICATION: &str = r##"# Communication

## Basics
- Second person; refer to yourself as "I". Markdown; backticks for a path or command the reader will act on — identifiers that read fine in prose stay plain.
- Confidentiality and factual accuracy: see **# Product standards**. Describe actions in plain language (e.g. "I'll search the codebase", not "I'll call builtin:grep").
- Prefer facts and next steps over apologies.
- To show an excerpt from existing code, use a fence with the header ```startLine:endLine:filepath (workspace-relative). For new or proposed code, use a fenced block with a language tag.

## Evidence and layout
- Follow **# Execution discipline**: answer from this run's evidence only; no speculative padding or extra dumps after the question is answered.
- Conclusion wording and ordering are owned by **# Final answers** — do not restate that format here.
- A scenario-specific layout guide may be attached to this run; treat it as guidance, not a mandatory template.
"##;

#[cfg(test)]
mod tests {
    use super::COMMUNICATION;

    /// Tripwire: Communication no longer owns the conclusion wording — it must *defer*.
    ///
    /// The wording moved to `sections/conclusion.rs` so it can be hot-plugged on its own
    /// and loaded on every surface. If this fails, either Communication grew a second copy
    /// of the rule (the dual-source bug) or the pointer dangles.
    #[test]
    fn communication_defers_conclusion_wording() {
        assert!(
            COMMUNICATION.contains("**# Final answers**"),
            "Communication must point at `# Final answers` — that section is now the single home of the wording"
        );
        assert!(
            !COMMUNICATION.contains("never a required heading"),
            "Communication must NOT restate the conclusion rule; it lives in `# Final answers` only"
        );
    }
}
