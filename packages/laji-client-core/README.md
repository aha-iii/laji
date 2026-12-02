# @laji/client-core

Client-side core shared by the Laji clients (VS Code extension, Electron
desktop). Pure TypeScript: no `vscode`, no Electron, no DOM. Consumers bundle it
from source (esbuild / vite), so there is no compiled output in the repository.

| Entry point | Contents |
|-------------|----------|
| `@laji/client-core/daemon/socket` | endpoint file (`daemon.endpoint`) discovery and parsing, data/runtime dir rules, gRPC target strings, bearer-token interceptor |
| `@laji/client-core/daemon/client` | `DaemonClient`: `AgentDaemon` + `AgentSession` over the discovered endpoint, `.proto` loaded at runtime from the consumer's `dist/proto` |
| `@laji/client-core/daemon/lifecycle` | `DaemonManager`: probe / auto-start / stale-endpoint cleanup / reconnect with backoff |
| `@laji/client-core/daemon/launcher` | binary lookup (`laji` CLI preferred, `lajid` second) and spawn options |
| `@laji/client-core/daemon/errors` | gRPC status codes → single-line user-facing text, `DaemonError` |
| `@laji/client-core/daemon/reconnect` | reconnect backoff policy |
| `@laji/client-core/shared/protocol` | wire shapes of the proto messages as loaded with `keepCase: true` |
| `@laji/client-core/shared/events` | `RunEvent` normalisation (unknown payloads become a generic item) |
| `@laji/client-core/shared/model` | conversation view model (runs, timeline items, connection state, model options) |
| `@laji/client-core/shared/reducer` | conversation reducer used by both the host and the UI |
| `@laji/client-core/shared/messages` | host ↔ UI message protocol with decoders |
| `@laji/client-core/shared/{args,diff,prompt,models,summary,indexView}` | tool-argument summaries, unified-diff helpers, `@path` parsing, model presets, run-summary and index-status formatting |
| `@laji/client-core/build/proto` | build step that copies `Nerve-agent/proto` into a consumer's `dist/proto` |

## Development

```bash
cd Nerve-agent            # npm workspaces root
npm ci

npm run typecheck -w @laji/client-core
npm run lint -w @laji/client-core
npm test -w @laji/client-core
```

## Boundaries

- Anything that needs the editor API (`src/panel/**`, `src/status/**` in the
  extension) or Electron (`src/main/**` in the desktop app) stays in its app.
- The React chat components still live in the extension's `webview/src`; the
  desktop app references them by alias. They import this package's `shared/*`
  types through the extension's `src/shared/*` re-export files.
- Transport changes (Unix socket, loopback TCP + token, named pipe) are confined
  to `daemon/socket.ts`; both clients pick them up without further edits.
