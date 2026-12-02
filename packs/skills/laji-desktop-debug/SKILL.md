---
name: laji-desktop-debug
description: >-
  Use when debugging the Laji desktop app itself (Electron renderer + Rust daemon): text
  selection or clipboard breaking, frozen or unresponsive UI, runaway re-render or effect
  loops, "I changed the source but nothing happened", or a daemon that will not start.
  Covers reproduction on the real build, measuring renderer churn, and isolating the causal
  variable. Triggers: 选不中, 拖选, 全选, 界面卡死, 无限重渲染, DOM churn, daemon endpoint 超时,
  laji serve 报错, laji-dev 镜像, dist/renderer 不生效.
---

# Debugging the Laji desktop app

## Three rules first

1. Do not trust "I only changed X". Reproduce and get the raw error before reasoning about cause.
2. When a child process swallows stderr, **run the binary in the foreground**. That is the fastest route to the real error.
3. For "DOM is rebuilt every frame" class bugs, **static CSS/code auditing gives you false confidence**. Measure instead.

## 1. Project map

| Item | Path |
|---|---|
| Canonical repo | the checkout you are in |
| Dev mirror | `%LOCALAPPDATA%\laji-dev` (`.laji-canonical-root` points at the repo) |
| Runtime data | `%LOCALAPPDATA%\laji` (`config.toml`, `daemon.pid`, `run\daemon.endpoint`, `run\host-bridge.endpoint`) |
| Desktop settings (**source of truth**) | `%APPDATA%\Laji Agent\User\settings.json` |
| Shared UI package | `packages/laji-ui/src` (alias `@nerve-ext/webview/*`) |

`apps/laji-agent/scripts/dev.mjs` reads `.laji-canonical-root` and sets `LAJI_DEV_REPO`.
In dev, `packages/**` is read from the repo, while `apps/laji-agent/src/**` comes from the **mirror copy**.

## 2. Where a change takes effect

| Changed | Command | Effect |
|---|---|---|
| `packages/**` | — | dev reads the repo directly; HMR is enough |
| `apps/laji-agent/src/renderer/**` | `npm run dev:win` | robocopy repo → mirror, rebuilds a stale `dist/renderer` |
| `apps/laji-agent/src/main/**` | `npm run build:main` | **requires an app restart**; no HMR |
| `apps/laji-agent/src/main/**` while a run must survive | `npm run build:win:no-restart` | rebuilds `dist/main` but leaves Electron up (its daemon restart would fail the live run with `daemon_restarted`); relaunch to apply |
| "Which copy is actually running?" | `md5sum <repo file> <mirror file>` | mismatch = mirror not synced |

## 3. Daemon will not start

`daemon start` reporting `timed out after 10000ms waiting for daemon endpoint` almost always means
`laji serve` exited immediately, and `spawn_daemon()` redirects its stderr to null. Run it in the foreground:

```bash
timeout 12 ./laji.exe serve      # the real error appears on stderr
```

Previously seen: `error: [[model.profiles]] name "X" must match [A-Za-z0-9_-]+` — a profile name with a
dot. Editing `config.toml` alone is a temporary fix: the desktop writes `settings.json` `models[].id`
back out via `model-config-sync.ts`, so fix the id at its source.

Also note: the in-process private gRPC host does **not** write the shared `daemon.endpoint`

## 3.1 TRAP: running a `laji` CLI command can KILL a running parent run

Symptom: a live run suddenly fails with
`Run failed: daemon exited while this run was in progress`
(`error{code:"daemon_restarted"}`), yet the daemon never disconnected.

Cause: `apps/laji/src/client.rs:201-207 ensure_daemon(spawn=false)` does **not** connect to the
external daemon when `LAJI_USE_DAEMON` is unset (and nothing in the repo ever sets it to `1`).
So any `laji runs list` / `laji runs show` / `laji ping` executed from `run_terminal` boots a
**full in-process host** (`in_process.rs` → `crates/laji-host/src/serve.rs:127 serve_embedded()`),
whose `boot_host` unconditionally runs `executor.recover_interrupted()`
(`crates/laji-host/src/boot.rs:288` → `crates/laji-runtime/src/executor.rs:337`) — which marks
every non-terminal run in the shared `state.db` as Failed, **including the parent run that
spawned the CLI**.

Forensic fingerprint: the App log shows `seq gap last=N got=M; full replay from seq 0`
(`session.ts:1141`) with **no** `starting daemon` / `not reachable` around that moment —
events were written straight to the DB by another process, never published on the daemon's bus.

Also: daemon stdout/stderr is discarded (`launcher.ts:38-44 stdio:"ignore"`,
`apps/laji/src/main.rs` tracing→stderr) and there is no panic hook, so a real daemon crash is
currently **unprovable from logs**. Fix directions (not yet implemented): instance/lease check
or skip-recover for embedded hosts in `recover_interrupted()`; redirect daemon stderr to
`%LOCALAPPDATA%\laji\logs\`; `panic::set_hook`; audit diagnostic events for boot/exit.

(`crates/laji-host/src/serve.rs`), so an empty `run/` while the app runs normally is expected.

## 4. Renderer / UI debugging

### 4.1 Get runtime evidence

| Question | Tool |
|---|---|
| Is something redrawing every frame? | `builtin:app_probe` — DOM mutation count + mutation hotspots |
| Is IPC/polling driving it? | `builtin:app_probe` — `ipc_calls` per method |
| Can I reproduce the user's gesture? | `builtin:app_input` — real key/mouse synthesis, incl. drag ranges |
| What is the live DOM/computed state? | `builtin:app_eval` |

These need the desktop app running with its host bridge up (`run/host-bridge.endpoint`).
If the bridge reports unavailable, say so — never substitute a guess for a measurement.

**Assembly contract**: `app_probe` / `app_eval` / `app_input` are **Debug-mode-only**
(`ApprovalMode::Debug`), gated in `crates/laji-runtime/src/run_capabilities.rs::resolve_run_tools`.
An ordinary Ask / Auto / Plan run does not even advertise them, and switching the run's mode
mid-flight re-resolves the tool set. If they are missing, the run is not in Debug mode —
do **not** conclude the tools are unimplemented.

### 4.2 The decisive numbers

A root cause in this area must be backed by a measurement, e.g. "19,998 DOM mutations in 1.5s,
hotspot `div.md-chunk`, `editor:list` ≈1100 calls/s — while the IDE view shows 0".
CPU profilers only tell you React is busy; they do not tell you it is rebuilding text nodes.

### 4.3 Isolation is the gold standard

Disconnect exactly one suspected wire (leave everything else untouched). The symptom must
disappear **entirely** for causality to hold. When the fix touches two places, run a
pre/post combination matrix — "it works now" is not evidence.

### 4.4 Known shape: selection breaks because of a re-render loop

Symptom: select-all / drag-select fail in one surface but work in another.
Cause class: an unstable `useCallback` dependency makes an effect re-run every render, which calls
IPC, which `setState`s a fresh array, which re-renders — React then replaces the text nodes the
`Range` points at, and the selection is invalidated. Fix with a ref for the latest callback plus a
value-equality guard before `setState`; both layers are worth having.

### 4.5 Text-selection CSS recipe (repo convention — easy to misapply)

A selection root must be `display:block/flow-root` + `overflow:visible` + `cursor:text` +
`user-select:text` + `-webkit-app-region:no-drag`. Avoid `display:flex`, scrollports
(`overflow:auto/hidden`), `contain:`, and `user-select:none`.

**Measure DOM churn before auditing CSS.** This recipe is correct and still was not the culprit.

## 5. Environment pitfalls

- Some shells/tools on Windows capture stdout badly — prefer a shell you can read output from.
- Batch deletion of many files may be blocked by the sandbox; delete directory-by-directory.
- `index.html` inline scripts are blocked by the production CSP — a known-benign console error.

## 6. Order of work

1. Get the symptom and the exact reproduction conditions (do not accept "I only changed X").
2. Find the source of truth; diff against a control environment (IDE vs console, mirror vs repo).
3. Reproduce for real; capture the raw error.
4. State a hypothesis **plus the number it predicts**.
5. Measure with `app_probe` / `app_input`.
6. Isolate the variable.
7. Fix minimally; justify each edit by mechanism, not by "it worked".
8. Delegate independent verification to the `verifier` expert — hand it only the symptom and the repro, never your analysis.
9. Confirm the change actually took effect (mirror synced? rebuilt? restarted?) and tell the user the command.
