---
name: test-driven-development
description: >-
  Use when implementing any feature or bugfix, before writing implementation
  code. Write a failing test first, then make it pass with minimal production
  code.
---

# Test-Driven Development

## Workflow

1. **Red** — write the smallest test that expresses the desired behavior; run it and confirm it fails for the right reason.
2. **Green** — implement the minimum code to pass the test.
3. **Refactor** — clean up while keeping tests green.

## Scope rules

- One behavior per test when possible
- Do not skip the failing step to "save time"
- Run tests in WSL for Rust/Go in this monorepo (`wsl-scripts` skill)

## When to skip

Only skip TDD when the user explicitly asks for a spike or documentation-only change with no executable behavior.
