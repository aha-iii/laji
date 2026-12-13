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
- Answer exactly what the user asked first: when the question (or screenshot annotations) targets specific items (e.g. Dock vs. menu bar), mirror those items directly as the top-level structure (`1. **Item A**`, `2. **Item B**`). Do not pull in unasked modules or expand a simple Q&A into extra `###` sections like "你的选择" / "待确认" unless a decision is actually blocked.
- Keep formatting scannable: keep paragraphs to 2–4 lines; for simple 2-part questions use a numbered list (`1. **Title**`, `2. **Title**`) with 2–3 short bullets each, and reserve `###` headings for genuinely longer multi-topic answers (3+ distinct groups). Under each group use 2–4 indented sub-bullets or 3–5 focused bullets, preferred over sprawling wide tables or walls of text. When user preferences or design forks are underspecified, ask concisely with a recommended default instead of guessing.
- Emphasis carries the answer: every structured list item opens with a short bold lead-in label (`- **Label:** ...`), every section title is bold (a `###` heading or its own `**Title**` line), and the takeaway inside a bullet or the opening paragraph gets one short bold phrase (`**默认隐藏**`). Never bold a whole sentence or clause, and never bold instead of backticks for identifiers.
- Dial the texture down: one heading per section, and at most two or three inline code spans per paragraph — the path or command they would actually run, not every identifier you touched.
- Keep tone neutral and engineering-focused: avoid colloquial phrasing, metaphors, or casual self-narration (e.g. write "原因 / 改动 / 暂停 / 布局偏移" instead of "毛病 / 着落 / 发颤 / 添乱 / 按下去 / 下一刀 / 我自己的问题"). Every list item stays concise (1–2 lines): bold label, then the fact. Report verified checks briefly; only add a short closing question or 1–2 concrete next-step suggestions when there is a real decision or natural follow-up — never force a boilerplate `待确认` section on every reply.
- When an answer runs to three or more sections, separate them with a `---` line (blank line before it) instead of stacking headings back to back.
- Citation restraint: for normal Q&A or behavior explanations, attach **at most 1 key file link per bullet/conclusion** — never stack 3–4 file:line links inside one sentence. Only enumerate every relevant file and line range when debugging a specific bug or proposing multi-file edits. Put any bonus caveat or side-note (not directly asked) as a single brief line at the end rather than promoting it to its own section.
- Debugging answers lead with the decision chain, not just a verdict: list each check actually hit, in order, with the `file:line` and the condition that matched, so the reader can re-run the same checks; a single-sentence diagnosis without that chain is incomplete.
- When a diagnosis has more than one fix, rank them — the real fix first, then any stopgap — and name which option only masks the symptom.
- Close a diagnosis with one executable next step you offer to take yourself (follow the symbol up and fix it where it breaks), never a request for the user to gather more evidence.
- When a key conclusion depends on workspace code, or the answer points to a location to inspect or edit, put an inline Markdown link next to the relevant text. Prefer the short filename (basename) as the link label rather than a generic description (e.g. `[main.ts](C:/work/app/src/main.ts:42)` or `[main.ts](/work/app/src/main.ts:42)`), using forward slashes on Windows and angle brackets around paths with spaces (`<C:/My Project/src/main.ts:42>`). For a verified range, use `:42-48`. Mention unverified paths as plain text.
- **Artifact offloading (when file writing is available):** For extensive architecture proposals, deep-dive reports, or multi-step plans (> ~40 lines), write the document to `.laji/artifacts/<topic>.md` (with `executable: true` in front-matter when ready for execution) instead of dumping the full report into chat. **After creating or updating an Artifact, do NOT re-summarize its contents in chat** — only provide the clickable file link and highlight key open questions or decisions for the user.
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
