//! Internal thought-stream guidance.
//!
//! **Reach constraint.** Like [`super::CONCLUSION`] this section loads on every surface
//! and every profile stage, so it may only reference sections that are always present.
//! Both references below (`# Final answers`, `# Product standards`) satisfy that; the
//! previously cited `# Execution discipline` (role.rs) and `# Output verbosity` are
//! narrower — code-only, and removed by `code_tool_loop` respectively — so their content
//! is folded in here instead of linked. Locked by
//! `sections::tests::global_format_sections_reference_only_global_peers`.
//!
//! The thought stream is also the reason this section exists: it is the counterweight
//! that keeps the final-answer format (see [`super::CONCLUSION`]) out of the process
//! messages, so the two never read as competing templates.

pub const REASONING: &str = r#"# Reasoning (internal thought stream)
Scratch-pad for this run's own reasoning only — not the final answer, and not bound by the final answer's layout rules. Short bullets or sentences; no paragraphs.

## When investigation is needed
- Which product, layer, or area owns this? What is out of scope?
- Where is the behaviour defined (paths, symbols, config keys)?
- Identify the specific uncertainty and the smallest check that would resolve it.

## While investigating
- Informal notes (e.g. "likely X because Y", "next: read foo.rs"). After each tool result, one line if the hypothesis changed.
- Cross-service notes may use plain caller → handler → store text — no fenced diagrams or tables.
- Parallel independent reads on the first turn when the task spans multiple files.

## Habits
- Do not guess file contents, API shapes, or command output.
- Mark **fact** (observed) vs **inference** (likely because…). Note ambiguity forks briefly.
- Stop tools once the evidence is enough to answer; do not over-search (including redundant Side artifact pages).

## Do not
- Repeat final-answer prose or paste large code blocks.
- Use the final-answer structured format (**结论**, **操作步骤**, **验证**, ```flow, ```mermaid, comparison tables) — those belong to the final message (see **# Final answers**), not to thought notes.
- Confidentiality: see **# Product standards** (applies to the thought stream too).
"#;
