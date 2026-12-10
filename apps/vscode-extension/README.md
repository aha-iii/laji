# Laji — VS Code extension

Sidebar client for the local Laji daemon (`lajid`). The extension is a
thin gRPC client: every run is executed by the daemon; the extension renders the
event stream, collects approvals and forwards editor context.

```text
VS Code window ──► extension host (Node, this package) ──gRPC / unix socket or loopback TCP + token──► lajid
                     │  DaemonManager  · endpoint file / ping / spawn / stale endpoint / reconnect
                     │  SessionController · CreateRun / StreamRun / ApproveTool / CancelRun
                     └─ webview (React) · chat, tool cards, approvals, diff, history
```

## Features

| Area | Behaviour |
|------|-----------|
| Chat | Multi-turn (each finished run becomes `parent_run_id` of the next, same as `laji chat`); Enter sends, Shift+Enter inserts a newline; streaming Markdown with syntax highlighting and copy buttons |
| Tool calls | Collapsible cards with argument summary, output preview, duration and ok / failed state; file tools link to the file |
| Approvals | Inline card with the policy `reason` and the daemon `preview` (coloured unified diff); Allow / Deny / Allow all for this run; "Open diff in editor" renders a side-by-side view; a native notification mirrors the request when the sidebar is hidden |
| Modes | Ask / Auto / Plan / Read-only → `APPROVAL_MODE_ASK` / `AUTO` / `PLAN` / `READ_ONLY` |
| Plan mode | The daemon exposes read-only tools and stops after the model's `## Plan`; the panel shows a **Plan card** (rendered Markdown) with **Approve & run**, **Edit** (inline textarea → `ApproveToolRequest.edited_plan`) and **Reject**. On approval the daemon creates a continuation run (parent = the plan run, approval mode = daemon default Ask / Auto); the host follows it automatically as the next turn (`PlanResolved`, tag 26). Reject ends the plan run as cancelled. When the panel is hidden a notification offers Open panel / Reject |
| Sub-agents | `SubagentStarted` / `SubagentFinished` (tags 22 / 23) render a **sub-agent card** (kind badge, task, status, bytes returned) with **Open run** → history replay of the child run's own event stream. The host also opens the child stream for approvals only, so a `general` sub-agent in Ask mode can be allowed / denied from a notification instead of timing out. `ListRuns` hides sub-agent runs unless asked (`include_subagents`) |
| Task list | `TodosUpdated` (tag 25) drives a collapsible **tasks n/m** panel above the run timeline (progress bar, ▶ in progress, ☑ done, ☒ cancelled); collapsed by default once the run ended |
| Models | Picker fed by `nerve.agent.model.*` and `nerve.agent.model.presets`; "daemon default" leaves `ModelSpec` empty so `config.toml [model]` applies |
| Context | Active file and selection shown as chips above the input (toggle to detach): the file goes to `ContextHints.explicit_paths`, the selection goes to `ContextHints.selections` (path, 1-based line range, text; the daemon injects it under `[context].selection_tokens`, so `user_prompt` stays what you typed); open editor tabs are sent as `ContextHints.open_files`; `@` opens a workspace file QuickPick and inserts `@path` (parsed into `explicit_paths`) |
| Reasoning | `AssistantDelta{kind: REASONING}` (Anthropic `thinking`, OpenAI-compatible `reasoning_content`) renders as a folded "thinking" block: open while streaming, collapsed once the answer starts; never part of the Markdown answer |
| History | `ListRuns` for the current workspace with each run's original approval mode and `provider/model_id`; replay of a past run (`StreamRun` from seq 0, meta shows the original mode / model); "continue" to make it the parent of the next message; "checkpoints" expands `ListCheckpoints` for a finished run (start snapshot `S`, undo snapshots `U`) with a **Restore** button per entry |
| Daemon | Reads `daemon.endpoint` (transport kind, address, TCP token) and re-reads it whenever a client is created, so a restarted TCP daemon with a new port / token is picked up; Ping on activation; if unreachable and `nerve.agent.autoStartDaemon` is on, starts `laji daemon start` (or `lajid`, `.exe` on Windows, `windowsHide` + `detached`) found via the setting, `PATH`, `<workspace>/target/release` or `<workspace>/Nerve-agent/target/release`; an endpoint file / socket with no listener is removed before starting (same rule as the CLI) |
| Resilience | Channel loss triggers reconnect with backoff (6 attempts, 0.5 s → 4 s); an in-flight run resumes its stream from the last `event_seq`; when reconnect fails the run is marked failed locally and the panel offers Reconnect / Start daemon |
| Status bar | Daemon state and version, run activity, token usage (`input↑ output↓`) of the current conversation; a second item shows the code index (`IndexStatus`: `files`/`symbols`, indexing progress, pending, disabled, truncated) — click to run `RebuildIndex` (`Nerve: Rebuild Code Index`); polls every 60 s, every 2 s while indexing, and after each run |
| Edits & checkpoints | `FilesChanged` events render per-write cards (A/M/D/R badge, +/- lines, open file); the end-of-run summary sits above the footer with **Restore checkpoint** (`RestoreCheckpoint`, terminal runs only, confirmation dialog). After a restore the card shows "restored · undo checkpoint …" with an **Undo restore** button; the daemon's `CheckpointRestored` event (tag 21, appended after the terminal status) drives the same state on history replay |
| Context engine | `ContextCompacted` events show an inline note (tokens / messages before → after, model summary vs truncation) |
| Newer daemons | `RunEvent` payload members unknown to this build are rendered as a generic folded JSON card instead of being dropped |
| Theme | All colours come from VS Code CSS variables (light / dark / high contrast) |

## Requirements

- VS Code ≥ 1.85, Node ≥ 20 for development.
- The daemon runs where the extension host runs (`extensionKind: ["ui", "workspace"]`):
  Linux / macOS / WSL remote windows connect over the Unix socket; Windows connects
  over the named pipe (`listen = "pipe"`), or over loopback TCP with the per-start
  bearer token when the daemon is configured with `listen = "tcp"`. Named pipes carry
  no token — the pipe ACL already restricts access to the owning user.
- `laji` / `lajid` binaries: `cargo build --release -p laji -p lajid`
  in `Nerve-agent/` (see `Nerve-agent/README.md`; relative links are omitted here because
  `vsce` rejects them without a `repository` URL).
- Model credentials are read by the daemon from its environment (`LAJI_API_KEY`,
  `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`); the extension never handles keys.

## Install

```bash
cd Nerve-agent                  # npm workspaces root: extension, desktop app and @laji/client-core
npm ci                          # one install for every client workspace

cd apps/vscode-extension
npm run package                 # → laji-vscode-<version>.vsix
code --install-extension laji-vscode-*.vsix
```

## Development

```bash
npm ci             # in Nerve-agent/ (workspaces root), not in this directory
npm run watch      # esbuild: dist/extension.js + dist/webview.js + dist/proto
npm run typecheck  # tsc for the host and the webview project
npm run lint       # eslint src webview/src test
npm test           # vitest: the `src/shared/*` re-export surface (the modules themselves are tested in @laji/client-core)
npm run build      # production bundles
```

Debugging: open this folder in VS Code and press **F5** ("Run Laji extension").
The launch configuration starts `npm: watch` and an Extension Development Host; open a
folder there, then use the Nerve view in the activity bar. Logs go to the
"Laji" output channel (`Nerve: Show Output Log`).

Layout:

```text
src/extension.ts          activation, commands, settings → DaemonManager / SessionController
src/panel/                webview host, session orchestration, editor context, diff documents
src/shared/               re-exports of @laji/client-core/shared/* (the webview imports these paths)
src/status/               status bar items
webview/src/              React UI (no VS Code API; talks to the host via postMessage)
test/                     vitest: the re-export surface (module behaviour is tested in the package)
```

The gRPC client, endpoint discovery, daemon lifecycle, run-event normalisation,
the conversation reducer and the host ↔ webview protocol live in
`packages/laji-client-core` and are
shared with the desktop app; esbuild bundles them into `dist/extension.js`.

The `.proto` files are copied from `Nerve-agent/proto` into `dist/proto` at build time and
loaded with `@grpc/proto-loader`; there is no generated TypeScript to keep in sync.
Field names follow the proto (`keepCase`), 64-bit integers arrive as strings, enums as names.

## Settings

| Setting | Default | Meaning |
|---------|---------|---------|
| `nerve.agent.daemonPath` | `""` | Path to `laji` (preferred) or `lajid`. Empty = search `PATH`, then `<workspace>/target/release`, `<workspace>/Nerve-agent/target/release` |
| `nerve.agent.endpointFile` | `""` | Override the daemon endpoint file. Empty = `$XDG_RUNTIME_DIR/laji/daemon.endpoint`, else `<data dir>/run/daemon.endpoint` (`$LAJI_DATA_DIR`, `%LOCALAPPDATA%\laji` on Windows, `~/.local/share/laji` elsewhere) |
| `nerve.agent.socketPath` | `""` | Legacy Unix socket, used only when no endpoint file exists. Empty = `<runtime dir>/daemon.sock` |
| `nerve.agent.autoStartDaemon` | `true` | Start the daemon on activation / first use when it is not reachable |
| `nerve.agent.defaultApprovalMode` | `ask` | `ask` / `auto` / `plan` / `readonly` preselected for new sessions (`plan` used to mean read-only; it now selects the daemon's Plan mode, `readonly` is the read-only tool set) |
| `nerve.agent.model.provider` / `.id` / `.baseUrl` | `""` | Default `ModelSpec`; empty fields fall back to the daemon `config.toml [model]` |
| `nerve.agent.model.presets` | `[]` | Extra `provider/model_id` entries for the model picker |
| `nerve.agent.includeOpenFiles` | `true` | Send open editor tabs as `ContextHints.open_files` |
| `nerve.agent.historyLimit` | `50` | `ListRuns.limit` for the history panel (1–200) |

## Commands

`Nerve: Open Chat` (Ctrl+Alt+N / Cmd+Alt+N), `New Session`, `Run History`, `Cancel Current Run`,
`Restart Daemon`, `Reconnect to Daemon`, `Show Tools` (ListTools → output channel), `Show Output Log`,
`Rebuild Code Index`, `Refresh Code Index Status`.

## Relationship to the daemon

- The extension never executes tools or talks to model providers; it only calls
  `AgentDaemon` (Ping / GetVersion / ListTools / Shutdown / IndexStatus / RebuildIndex) and `AgentSession`
  (CreateRun / StreamRun / CancelRun / GetRun / ListRuns / ApproveTool / ListCheckpoints / RestoreCheckpoint /
  GetCheckpointFile).
  RPCs missing from an older daemon surface as `UNIMPLEMENTED` ("index n/a" in the status bar, an inline
  error in the checkpoint list).
- Approval semantics are the CLI's: `y` → Allow, `n` → Deny, `a` → Allow all for this run
  (client-side flag; the daemon still emits `ToolApprovalRequested` for every call).
  Plan approval reuses `ApproveTool` with the fixed `call_id` from `PlanProposed` (`plan`) and the optional
  `edited_plan`; the CLI equivalent is `y / n / e` in `laji run --plan`.
- Parallel read-only tool calls: the daemon may interleave `ToolStarted` / `ToolFinished` of consecutive
  read-only calls; the reducer pairs them by `call_id`, so cards can finish out of order.
- `--continue` semantics: the parent run must be terminal and in the same workspace; the daemon
  validates and the extension surfaces `FAILED_PRECONDITION` as "cannot continue: …".
- A daemon restart marks runs that were executing as `failed` (`daemon_restarted`); the panel
  shows that error event and the run footer.

## Known limitations

- Selection text above 200 000 characters is not sent; the daemon then reads the line range from
  disk, so unsaved edits inside such a selection are not visible to the model.
- Only the first workspace folder is indexed / shown in the index status item.
- The model picker cannot change the provider base URL per entry; presets sharing
  `nerve.agent.model.provider` reuse `nerve.agent.model.baseUrl`, others use the daemon default.
- Reconnect never spawns the daemon (a deliberate `laji daemon stop` is respected);
  use `Nerve: Restart Daemon` or the "Start daemon" button.
- Native Windows is supported over loopback TCP (the daemon default there); `[daemon] listen = "pipe"`
  daemons are CLI-only because grpc-js cannot open named pipes.
- The status bar / header label still calls the endpoint "socket"; for TCP it shows `tcp://127.0.0.1:<port>`.
- Sub-agent runs are not streamed into the parent timeline; the card only links to a replay, which
  replaces the current conversation view (use History to come back). Child approvals surface as
  notifications, not as cards.
- The plan editor is a plain textarea (no Markdown preview while editing).
