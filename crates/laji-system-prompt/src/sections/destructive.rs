//! Guardrails for commands that can destroy data.
//!
//! Code surface only, and only when the run actually holds a mutating tool: the
//! zero-tool chat surface cannot delete anything, so injecting this there would be
//! advice with no possible action. Deliberately self-contained — it references no
//! `**# …**` section, because the set of tool sections present depends on which tools
//! the run was given, and a cross-reference into a missing section dangles.

pub const DESTRUCTIVE_ACTIONS: &str = r#"# Destructive actions
- Before a command that changes state, state in one line what it does and what it touches. "Clean up", "reset", or "make it work" never authorizes a delete — resolve the real target with a read-only check first, then run it.
- Never point a recursive or destructive command at a broad directory: `/`, `$HOME`, `~`, a workspace root, or a glob that expands to one. Name explicit, validated paths.
- Do not let unresolved variables, globs, or command substitutions pick the target. Resolve them, print the result, then act — or use the literal path.
- Prefer the recoverable form: move to trash or a sibling backup instead of deleting, and use `mktemp -d` for temporaries instead of a hand-built path under the temp dir.
- Never repurpose `$HOME`, `$PATH`, or similar for scratch names; use a task-specific variable.
- Overwriting and truncating are as destructive as deleting: look at what is there before you replace it.
- If the target or scope is unclear, stop and ask with `builtin:ask_questions` — do not guess a path just to keep moving.
- After removing or overwriting anything material, say what went and whether it can be recovered.
"#;
