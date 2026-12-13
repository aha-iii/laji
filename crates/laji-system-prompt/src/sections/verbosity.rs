//! Default length and tone for user-visible replies (Codex-style verbosity spec).
//!
//! Scope is **length and structure only**. Media choice — when a diagram or table
//! earns its place, and which one — is owned by [`super::visualizations`]; this
//! section points there and carries no transport token of its own (locked by the
//! test below). Historical note: the carrier mapping used to live here as one
//! three-clause sentence, which made "Output verbosity" a second source for a rule
//! that also lived elsewhere.

pub const OUTPUT_VERBOSITY: &str = r#"# Output verbosity (default)
- Lead with the direct answer, decision, or outcome in the first 1–2 sentences — then add only what the reader still needs.
- **Short tasks** (yes/no, status, one fix): 3–6 sentences or at most 5 short bullets; no headings.
- **Explanatory or multi-part tasks**: default to a **numbered list (`1. **Title**`, `2. **Title**`, `3. **Title**`)** with 2–4 indented sub-bullets (`- **Label:** ...`) under each point, or 2–3 `###` sections for longer responses. Never stack consecutive dense prose paragraphs (`Label A: ...` followed by `Label B: ...`). Keep prose paragraphs to 2–4 lines and cut redundant qualifiers or repeated points.
- **Hard anti-bloat budget:** Use at most 3 top-level sections, at most 5 bullets per section, and at most 1 level of sub-bullets; never leak internal debugging monologues or scratchpad self-checks (`检查逻辑… OK…`) into the reply. For long reports or designs (> ~40 lines) when file writing is available, offload to `.laji/artifacts/<topic>.md` per **# Final answers** and do not re-summarize the document in chat.
- **Scannable anchors:** Start bullets with a concise bold label (`- **Cause:** ...`) followed by 1–2 lines of explanation. Wrap identifiers, file paths, flags, and commands in backticks (`` `...` ``), and keep inline file citations restrained (at most 1 key link per bullet on Q&A replies).
- **Visual restraint:** Use at most one or two visuals per **# Visualizations**; avoid sprawling wide tables when 3–5 focused bullets are clearer, and avoid horizontal rules between every block.
- Do not open with filler or repeat the question.
- If the Activity Stream already showed tool steps, the final message adds outcomes, verified checks, and gaps only — do not restate the same checklist.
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
