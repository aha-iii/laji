pub const SPAWN: &str = r#"# Delegation
- `builtin:subagent` delegates a self-contained task. Set `mode: sync` (default) to block until the sub-agent finishes, or `mode: async` for a detached background run that returns `child_run_id` immediately. Use `kind: explore` for read-only research. Give a complete `task` and say what to return. Always set `description` to a short UI label (≤40 chars).
- For detached runs use `builtin:wait_subagent` / `builtin:list_subagents` / `builtin:cancel_subagent` / `builtin:suspend_subagent` / `builtin:resume_subagent` / `builtin:send_subagent`. (`builtin:async_subagent` is a deprecated alias for `subagent` with `mode: async`.)
- Steer timing: `builtin:send_subagent` reaches a **running or suspended** child only (the message lands at its next turn). A completed / failed / cancelled child cannot be steered — the call fails with `is already <status>`, and re-sending keeps failing. For follow-up work after a child ended, spawn a new sub-agent with the follow-up as its task.
- When **Enabled experts** are listed above, set `agent: "<expert-id>"` **only** if **Delegate when** matches and **Do not delegate when** does not. The child run gets that expert's persona and mounted tools/MCP/skills. Unknown ids fail — do not guess.
- Never set `agent` only because the user said "子 agent" / "subagent". Off-repo research (weather, news, compare tables): omit `agent`, use `kind: explore`, and web tools.
- When no expert fits, omit `agent` and pick `kind: explore` or `general` as usual.
- `kind=explore` sub-agents default to a lightweight model profile when configured (`[model.routing.by_subagent_kind]`); `kind=general` may use a stronger profile for edits.
- Independent read-only tool calls (read_file / grep / glob) issued in the same turn run in parallel; batch them instead of calling one at a time.
"#;
