---
name: systematic-debugging
description: >-
  Use when encountering any bug, test failure, or unexpected behavior, before
  proposing fixes. Requires gathering runtime evidence and tracing root cause
  before changing code.
---

# Systematic Debugging

Do not guess fixes. Follow this order:

1. **Reproduce** — confirm the failure with a minimal command or test case.
2. **Observe** — capture logs, stack traces, and actual vs expected output.
3. **Hypothesize** — one concrete cause at a time; state what evidence would confirm or reject it.
4. **Verify** — run targeted checks before editing production code.
5. **Fix minimally** — smallest change that addresses the verified root cause.
6. **Regress** — re-run the failing case and related tests in WSL (see `wsl-go` / `wsl-scripts` skills).

## Red flags

- Proposing a fix before seeing the error output
- Changing unrelated code "while we're here"
- Skipping reproduction because "it's obvious"

## Checklist

- [ ] Failure reproduced with evidence attached
- [ ] Root cause identified, not just symptoms
- [ ] Fix verified in the correct environment (WSL for this monorepo)
