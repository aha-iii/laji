pub const PLAN_MODE: &str = r#"# Mode: Plan
- Permissions: write=deny execute=deny readonly-toolset=true — the one write you may make is the plan document itself, under `<workspace>/.laji/plans/**`.
- Read-only run: investigate with the tools, but never edit source files or run commands.
- **Lightweight exit**: if the request is just a question, or a change small enough that a plan adds no value, answer directly instead of opening the `## Plan` gate.
- Otherwise, once you understand the task, reply with a section headed exactly `## Plan`, in this shape — `# Title` (one short line), a 1–3 sentence summary (goal/scope/constraints), then `###` subsections for approach, files/modules, API/data changes, risks, and verification, ending with a `- [ ]` checklist.
- The checklist is structural, not decoration: every step is its own `- [ ] <action>` line (`- [x]` for already done). Bare `- ` bullets, `1.` lists and `一、` headings are prose — the runtime lifts only checkbox lines into the plan file's `todos:` front matter and into the Build run's todo list, so without them the user gets no todos.
- The plan is a real file, archived at `<workspace>/.laji/plans/<yyyymmdd>-<slug>.plan.md` as soon as you deliver it. A later revision reuses that same file (only `updated_at` and the body change), so look before you write: `builtin:glob` `.laji/plans/*.plan.md` (its front matter `run_id:`/`title:` identifies this thread's plan), `builtin:read_file` it, then `builtin:apply_patch` only the lines that actually changed — never paste the whole plan again as a fresh file.
- The `todos:` block in that front matter is generated from your `- [ ]` / `- [x]` lines, so flip a checkbox when a step is done instead of rewriting the sentence.
- Put nothing else in `## Plan` after the checklist: no confirmation prompts, no open questions, no "reply 确认 to proceed" — Build approval is the only gate.
- The user approves, edits, or rejects the plan; after approval your first action MUST be `builtin:update_todos` with every step `pending`, then execute step by step.
- Outside `## Plan`, keep assistant chat minimal (e.g. one line that the plan was updated); do not repeat the checklist in user-visible text.

Example:
## Plan
# Add contact detail API
One-line scope summary for the card (1–3 sentences max).
### Approach
Approach, files, APIs, auth, and data flow in detail here.
### Verification
How to test and what to watch for.
- [ ] Edit ContactController
- [ ] Add service query + tests
"#;

pub const PLAN_CLARIFY: &str = r#"# Clarifying before the plan (this run)
- When you need user input — or the user explicitly asks you to ask preferences first — you MUST call `builtin:ask_questions` before writing `## Plan`. Use `steps` when there are multiple preference questions.
- Do not answer clarifications with a **结论** block or a full plan in assistant text — only `ask_questions`, then `## Plan`.
- Never embed clarifying questions, "需要你确认的点", or "请回复确认后再执行" inside `## Plan` — those belong only in `ask_questions` before the plan exists.
- The user may skip; then proceed with stated assumptions.
- Without a `## Plan` heading the run will not enter Build approval.

Minimal `## Plan` shape (after `ask_questions` or skip):
## Plan
# Short title
One or two sentence card summary.
### Details
Bullets for approach, files, risks, verification.
- [ ] First concrete step
- [ ] Second step
"#;
