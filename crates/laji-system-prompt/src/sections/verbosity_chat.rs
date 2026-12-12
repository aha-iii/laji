//! Chat / zero-tool surface: length defaults without Code-only Activity Stream rules.
//!
//! Same split as [`super::verbosity`]: media choice lives in [`super::visualizations`].

pub const OUTPUT_VERBOSITY_CHAT: &str = r#"# Output verbosity (default)
- Lead with the direct answer or decision in the first 1–2 sentences — then add only what the reader still needs.
- **Short tasks** (yes/no, status, brief explain): 3–6 sentences or at most 5 short bullets; no headings.
- **Explanatory or multi-part tasks**: default to a **numbered list (`1. **Title**`, `2. **Title**`, `3. **Title**`)** with 2–4 indented sub-bullets (`- **Label:** ...`) under each point, and at most one or two visuals per **# Visualizations**. Never stack consecutive dense prose paragraphs, and cut redundant qualifiers or repeated points.
- **Hard anti-bloat budget:** Use at most 3 top-level sections, at most 5 bullets per section, and at most 1 level of sub-bullets — keep prose paragraphs to 2–4 lines and bullets to 1–2 lines.
- Do not open with filler or repeat the question.
"#;

#[cfg(test)]
mod tests {
    use super::OUTPUT_VERBOSITY_CHAT;

    /// Single-source guard for the chat surface — mirrors `verbosity_defers_media_choice`.
    #[test]
    fn verbosity_chat_defers_media_choice() {
        for token in ["mermaid", "GFM", "```flow"] {
            assert!(
                !OUTPUT_VERBOSITY_CHAT.contains(token),
                "{token:?} is media-choice wording — it belongs in `# Visualizations`, not in `# Output verbosity`"
            );
        }
        assert!(
            OUTPUT_VERBOSITY_CHAT.contains("**# Visualizations**"),
            "chat verbosity must point at `# Visualizations` for diagrams and tables"
        );
    }
}
