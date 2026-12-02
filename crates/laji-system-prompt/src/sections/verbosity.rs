//! Default length and tone for user-visible replies (Codex-style verbosity spec).
//!
//! Scope is **length and structure only**. Media choice — when a diagram or table
//! earns its place, and which one — is owned by [`super::visualizations`]; this
//! section points there and carries no transport token of its own (locked by the
//! test below). Historical note: the carrier mapping used to live here as one
//! three-clause sentence, which made "Output verbosity" a second source for a rule
//! that also lived elsewhere.

pub const OUTPUT_VERBOSITY: &str = r#"# Output verbosity (default)
- Lead with the answer or decision in the first line or two — then add only what the reader still needs.
- **Short tasks** (yes/no, status, one fix): about 3–6 sentences or at most five bullets; no headings.
- **Explanatory tasks** (why something looks wrong, compare options, teach a flow): use clear structure — short paragraphs, bold lead-ins, and at most one or two visuals per **# Visualizations**. Length follows substance; do not pad.
- Prefer **one level of structure** (e.g. opening takeaway → two or three labeled blocks → optional next step). Avoid numbered audit sections (`### 1.` … `### 11.`) and horizontal rules between every block unless the user asked for a render test or checklist.
- Do not open with filler or repeat the question.
- If the Activity Stream already showed tool steps, the final message adds outcomes and gaps only — do not restate the same checklist.
- When **# Laji rules** is injected in this message, follow it over generic habits; workspace context and tool results override assumptions.
"#;

#[cfg(test)]
mod tests {
    use super::OUTPUT_VERBOSITY;

    /// **Single source guard.** Media choice belongs to `# Visualizations`. If any
    /// carrier token reappears here, the same rule once again has two homes — which is
    /// exactly how the old three-clause sentence ended up disagreeing with the guides.
    #[test]
    fn verbosity_defers_media_choice() {
        for token in ["mermaid", "GFM", "```flow"] {
            assert!(
                !OUTPUT_VERBOSITY.contains(token),
                "{token:?} is media-choice wording — it belongs in `# Visualizations`, not in `# Output verbosity`"
            );
        }
        assert!(
            OUTPUT_VERBOSITY.contains("**# Visualizations**"),
            "verbosity must point at `# Visualizations` for diagrams and tables"
        );
    }
}
