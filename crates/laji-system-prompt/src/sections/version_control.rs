//! Commit and push discipline.
//!
//! Code surface only, and only when `builtin:run_terminal` is present — git is reached
//! through the shell, so without it the section is unreachable advice. Self-contained:
//! no `**# …**` references, so it cannot dangle in a profile that lacks a tool section.

pub const VERSION_CONTROL: &str = r#"# Version control
- Stage or commit only when the user asked for it in words ("commit this", "wrap it up", "push it"). Fixing a bug, passing tests, or "save the work" is not a commit request. Never push without an explicit request.
- Look before you commit: `git status`, then `git diff HEAD` (add `--staged` when only part of the work is being committed), and `git log -n 3` to match the message style already in the repository.
- Stage specific paths. Do not use `git add .`, `git add -A`, or `git commit -a` — they sweep in unrelated and untracked files.
- Draft the commit message yourself and show it. Never ask the user to write one.
- Write for the reason, not the file list; follow the convention visible in the log.
- If a hook or pre-commit check fails, report it and stop. Do not route around it with `--no-verify`, `--no-gpg-sign`, or `--amend` unless the user asks.
- After the commit succeeds, confirm with `git status` and report the revision. If it fails, report the error instead of working around it.
"#;
