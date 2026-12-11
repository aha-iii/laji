---
name: generative-ui
description: Design and render compact, interactive HTML prototypes, visual walkthroughs, and UI comparisons using Laji's inline prototype preview. Use when explaining visual layouts, comparing UI variants, or demonstrating interactive state transitions.
---

# Generative UI & Interactive Prototypes

Use this skill when an explanation, design review, or UI proposal is clearer as an interactive visual artifact than static prose.

## Core Principles

1. **Follow Laji's deliverable contract**:
   - **Zero-file inline widget (preferred for lightweight interactive demos, option pickers, calculators, or pure chat)**: Emit a self-contained HTML+CSS+JS snippet directly inside a ```widget fenced block in the final reply — no workspace file needed. Inside a `widget` block, `window.lajiSendToChat(prompt, event)` is pre-wired to send a user selection back to the chat composer.
   - **Workspace prototype file (when the user wants a persistent file or multi-file app)**: Create or reuse a self-contained UTF-8 HTML file inside the workspace (e.g. `.laji/prototypes/<topic>.html`) and embed its workspace-relative path in a `prototype` fenced block in the final reply.
   - If inline preview is unavailable or the user asked for a standalone file, link to the saved HTML file directly.
2. **Compact, content-driven layout**:
   - Avoid bloated full-screen chrome or fake marketing headers. Focus immediately on the actual UI controls, data, or interactive concept being demonstrated.
   - Make controls respond in place with realistic sample data; never leave dead buttons or placeholder `TODO` handlers.
   - Post `window.parent.postMessage({ type: "laji:prototype-height", height: document.documentElement.scrollHeight }, "*")` on load/resize so the host fits the height cleanly, and optionally post `{ type: "laji:prototype-action", event: "...", prompt: "..." }` when a button triggers a host/chat action.
3. **Variant comparisons**:
   - When comparing 2+ design options for the same UI, provide labeled tabs above a shared preview stage so the user can switch live between variants using the same sample task.
   - Use a side-by-side grid only when the user explicitly asks to view variants simultaneously.
4. **Design quality**:
   - Use fluid `width: 100%` layouts (never leave a narrow left-aligned container with blank white space on the right) and `background: transparent` with theme-adaptive colors (`@media (prefers-color-scheme: dark)` and light mode support) so the widget blends cleanly into the host chat theme.
   - Keep CSS variables and state transitions crisp; test any non-trivial JS logic so there are no runtime errors.
