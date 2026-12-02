//! Chat / zero-tool surface: length defaults without Code-only Activity Stream rules.
//!
//! Same split as [`super::verbosity`]: media choice lives in [`super::visualizations`].

pub const OUTPUT_VERBOSITY_CHAT: &str = r#"# Output verbosity (default)
- Lead with the answer or decision in the first line or two — then add only what the reader still needs.
- **Short tasks** (yes/no, status, brief explain): about 3–6 sentences or at most five bullets; no headings.
- **Explanatory tasks**: short paragraphs or bullets; at most one or two visuals per **# Visualizations**.
- Prefer **one level of structure** (opening takeaway → one or two blocks → optional next step). Avoid numbered audit sections unless the user asked for a checklist.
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
