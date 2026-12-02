---
name: nerve-coding-standards
description: >-
  Use when writing or reviewing code in the Nerve monorepo (Rust / Go / TS).
  Enforces product boundaries, UI → API → Store layering, config-over-hardcode,
  and engineering-fact comments (no marketing or placeholder tone).
---

# Nerve Coding Standards

## Module boundaries

- Control-plane logic stays out of WAF runtime paths
- DDL only in `migrations/*.sql`; never `CREATE TABLE` in application Rust/Go
- UI uses `@nerve/ui` components; no parallel button/input CSS systems

## Layering

| Layer | May | Must not |
|-------|-----|----------|
| UI | Interaction | Direct DB / daemon internals |
| API | Auth, validation, orchestration | Core detection algorithms |
| Store | Persistence | Business verdicts in SQL |
| Domain | Rules, pipelines | HTTP, DOM |

## Comments and config

- Tunable thresholds belong in config files with units and env override notes
- Comments state invariants and protocol facts only — no "demo" or "temporary hack" tone

## Verification

- Rust/Go builds and tests run in WSL, not Windows host toolchains
- Shell scripts edited on Windows must be converted to LF before claiming scripts work
