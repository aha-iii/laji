//! Recommended concise layout for quick Q&A / behavior-explanation prompts.

pub const OUTPUT_QUICK_QA: &str = r#"# Output guide: quick Q&A
This is a focused question or behavior check. Keep the reply short, scannable, and aligned with **# Final answers** (opening conclusion, neutral tone).

- **Two-layer scannable layout (conclusion first, reason indented below):** For each item the user asked about, put the **bold conclusion on its own short line**, and indent the **why / evidence** underneath it so the reader's eye lands on the answer in 1 second.
- **No unasked sections or tangents:** Do NOT add `待确认`, `可做`, `下一步`, dev-only quirks, or "how to implement this later" unless the user explicitly asked for next steps.
- **Minimal code & links:** Keep at most **2–3 key file links across the entire reply** (omit line numbers unless the user will edit that line), and avoid packing multiple inline code spans into one sentence.

Example shape (reply in the user's language):
1. **First item**
   - **Short bold answer** (e.g. **Default is on** / **Not implemented**).
   - Brief reason in 1–2 indented sub-bullets, with at most 1 key file link:
     - First reason or condition.
     - Second reason if needed.
2. **Second item**
   - **Short bold answer**.
   - Brief indented reason in 1 short sentence.
"#;
