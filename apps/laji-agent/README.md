# Laji — desktop app

Standalone Electron client for the local Laji daemon (`lajid`). Like
the VS Code extension it is a thin gRPC client — every run is executed by the
daemon — but it owns its own window: a workspace ("space") switcher, a task list
across workspaces, a Monaco file/diff panel, an integrated terminal and a
workspace explorer.

![Home](docs/screenshots/home-dark.png)

![Conversation with an approval card](docs/screenshots/chat-dark.png)

## Architecture

```text
┌───────────────────────── Electron main process (Node) ─────────────────────────┐
│  DesktopDaemon      endpoint discovery · sidecar lookup · start/reconnect/stop │
│    └─ DaemonClient  gRPC (AgentDaemon + AgentSession), .proto from dist/proto  │
│  DesktopSession     CreateRun → StreamRun → approvals/plans → next turn        │
│  StateStore         userData/User/settings.json (prefs + session)               │
│  SecretStore        userData/secrets.bin (safeStorage-encrypted API key)       │
│  WorkspaceFiles     ignore-aware listing · lazy tree · bounded reads · git HEAD│
│  TerminalManager    node-pty processes (one per renderer tab)                   │
│  UpdaterService     electron-updater (generic provider; off without a feed)     │
│  IpcHub             validated request/response + push channels                  │
└───────────────▲───────────────────────────────────────────────▲────────────────┘
                │ contextBridge (preload, sandboxed)            │
┌───────────────┴───────────────────────────────────────────────┴────────────────┐
│  Renderer (React 19, no Node): sidebar · home · conversation · panel · settings │
│  Chat cards, composer, history panel = VS Code extension webview components     │
└────────────────────────────────────────────────────────────────────────────────┘
                                    │ gRPC (Unix socket / loopback TCP + token)
                                    ▼
                              lajid
```

### Process model

| Process | Contents | Notes |
|---------|----------|-------|
| main | gRPC client, daemon lifecycle, files, terminal, secrets, state, updater | `dist/main/index.cjs` (esbuild, CJS) |
| preload | `contextBridge.exposeInMainWorld("nerve", …)` | `dist/preload/index.cjs`, sandboxed, the only holder of `ipcRenderer` |
| renderer | React UI, Monaco, xterm.js | `dist/renderer/` (Vite), `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false` |

The renderer never sees Node, Electron or gRPC objects. It talks over two
channels: the chat session (the extension's `WebviewToHost` / `HostToWebview`
protocol, validated with the upstream decoders) and one typed request/response
channel for desktop-only capabilities (`src/shared/desktop-messages.ts`).

## Code shared with the VS Code extension

The transport layer and the view model live in the workspace package
[`@laji/client-core`](../../packages/laji-client-core/README.md); both clients
depend on it and bundle it from source. The React chat components still live in
the extension's `webview/src` and are referenced through the `@nerve-ext/webview/*`
alias declared in `tsconfig.renderer.json` and `vite.config.mts`; npm workspaces
at `Nerve-agent/package.json` hoist one copy of the shared dependencies.

| Import | Source | Used for |
|--------|--------|----------|
| `@laji/client-core/daemon/*` | `packages/laji-client-core/src/daemon/*` | `DaemonClient`, `DaemonManager` (start / stale endpoint / reconnect), launcher, endpoint discovery, checkpoint diff base, error mapping |
| `@laji/client-core/shared/*` | `packages/laji-client-core/src/shared/*` | event normalisation, conversation reducer, message protocol, models, `@path` parsing, diff helpers, run summaries |
| `@nerve-ext/webview/*` | `apps/vscode-extension/webview/src/*` | `Conversation`, `Composer`, `ToolCard`, `ApprovalCard`, `DiffView`, `FilesChangedCard`, `HistoryPanel`, `RunStatusBar`, `ConnectionBar`, `NoticeBar`, `Markdown`, `Icon`, webview reducer, `styles.css` |

Anything that needs the `vscode` module (`src/panel/**`, `src/status/**`) is not
imported; `src/main/session.ts` is the desktop host for the same protocol:

| Extension host | Desktop equivalent |
|----------------|--------------------|
| `vscode.Memento` | `StateStore` per-workspace session memory (mode / model / parent run) |
| `vscode.window.showInformationMessage` | Electron `Notification` (only when the window is not focused) and modal `dialog` for confirmations |
| `vscode.diff` / `openTextDocument` | `openDiff` / `openFile` desktop events → Monaco panel |
| active editor + selection | `EditorContext` pushed by the Monaco panel (`editor:context`) |
| `workspace.findFiles` QuickPick | own `@` picker: ignore-aware walk in the main process + fuzzy ranking (`src/shared/file-search.ts`) |

Because the components are the upstream ones, the desktop defines every
`--laji-*` variable they read in `src/renderer/theme.css` (light and dark), so
they render unmodified.

## Development

```bash
cd Nerve-agent            # npm workspaces root
npm ci                    # installs @laji/client-core, the extension and this app

cd apps/desktop
npm run rebuild:native    # node-pty against the Electron ABI (needed for the terminal)
npm run dev               # vite dev server + electron (auto polling on WSL /mnt)
npm run dev:static        # build renderer once + electron (no HMR; fallback when EMFILE)
npm run typecheck         # tsc: main/preload/shared and renderer projects
npm run lint              # eslint src test scripts
npm test                  # vitest (pure modules: IPC contract, state, files, secrets, session, …)
npm run build             # esbuild (main + preload + smoke) and vite (renderer)
npm start                 # run the built app
```

Environment:

- `NERVE_DESKTOP_VERBOSE=1` also prints info logs to stderr (they always go to
  `<userData>/logs/main.log`).
- `VITE_DEV_SERVER_URL` makes the main process load the dev server instead of
  `dist/renderer/index.html` (set by `npm run dev`).
- `NERVE_DESKTOP_DAEMON_START_TIMEOUT_MS` overrides how long a start attempt
  waits for the endpoint file plus a successful `Ping` (default 10 s, 30 s on
  Windows where Defender scans a freshly installed binary on first use). Values
  below 1000 are ignored with a warning.

### Verification without a display

```bash
npm run build
npm run smoke      # scripts/desktop-smoke.mjs
npm run capture    # scripts/capture-ui.mjs → docs/screenshots/*.png
```

`smoke` starts the real `target/release/lajid` in an isolated data /
config / runtime directory and drives the app's own daemon module through
Ping → ListTools → CreateRun → StreamRun → ListRuns → Shutdown. It runs under
`xvfb-run electron`, `electron` with `ELECTRON_RUN_AS_NODE=1`, or plain `node`
(`--runtime=xvfb|electron-node|node` forces one).

`capture` renders the built renderer with a stub bridge (`scripts/ui-capture/`),
applies the production CSP and screenshots the window with
`webContents.capturePage()`. It fails when the UI does not mount, logs a console
error (a CSP violation shows up here) or overflows horizontally, so it doubles as
a renderer smoke test.

## Daemon lifecycle

Binary lookup order (`src/main/sidecar.ts`):

1. packaged app: `<resourcesPath>/bin/laji[.exe]`, then `lajid[.exe]`
2. the `daemonPath` setting
3. `PATH`
4. development: `Nerve-agent/target/release`

The CLI is preferred over the daemon binary because `laji daemon start`
owns spawning, the stale-endpoint check and reading the same `config.toml` as the
terminal. Liveness is decided by `Ping`, never by a file existing; a lost channel
triggers the upstream reconnect policy and an in-flight run resumes its stream
from the last `event_seq`.

**Endpoint discovery lives in one function** — `discoverEndpointPaths()` in
`src/main/daemon.ts` — which returns the `daemon.endpoint` file and the legacy
`daemon.sock` path, mirroring `laji_core::config`:

| Platform | Endpoint file | Transport the daemon writes there |
|----------|---------------|-----------------------------------|
| Linux / macOS / WSL | `$XDG_RUNTIME_DIR/laji/daemon.endpoint`, else `~/.local/share/laji/run/daemon.endpoint` | `unix:<runtime dir>/daemon.sock` |
| Windows | `%LOCALAPPDATA%\laji\run\daemon.endpoint` (`%USERPROFILE%\AppData\Local` then `%TEMP%` when `%LOCALAPPDATA%` is unset) | `tcp://127.0.0.1:<random port>` plus a per-start bearer token |

`$LAJI_DATA_DIR` overrides the data directory on every platform, and the
`daemonPath` / endpoint-file settings override the lookups. Everything else goes
through the shared `DaemonManager`, so a further transport change (named pipes)
only touches that function. The token from the endpoint file is attached to every
call by a client interceptor, so nothing else in the app knows about it.

On Windows the sidecar is `resources\bin\laji.exe` (the CLI, which owns
spawning and the stale-endpoint check) with `resources\bin\lajid.exe` as
the fallback; the child is spawned detached with `windowsHide`, and the app waits
for the endpoint file and a successful `Ping` (see
`NERVE_DESKTOP_DAEMON_START_TIMEOUT_MS` above). An API key stored in Settings is
injected as `LAJI_API_KEY` into that child process only.

On quit the daemon is stopped **only if this app started it** (`Shutdown` RPC); a
daemon started from a terminal or shared with another client is left running.

## Settings & security model

- **Renderer isolation**: `contextIsolation: true`, `sandbox: true`,
  `nodeIntegration: false`, `webviewTag: false`. The CSP (`src/main/csp.ts`) is
  `default-src 'none'` with `script-src 'self'`, `connect-src 'self'`,
  `worker-src 'self' blob:` (Monaco's editor worker) and no remote origin;
  `window.open` and off-origin navigation are blocked, external links go to the
  OS browser.
- **IPC**: every request is validated against a schema and must come from the
  main frame of our own window; unknown methods and malformed payloads are
  rejected before dispatch.
- **API key**: entered in Settings, encrypted with Electron `safeStorage` (OS
  keychain / DPAPI / libsecret) into `userData/secrets.bin`, decrypted only in
  the main process and injected as `LAJI_API_KEY` into the daemon child
  process for the duration of a start attempt. A key already present in the
  environment always wins, integrated terminals get the variable stripped, and
  the renderer can write but never read it. Without an OS encryption backend the
  app refuses to store a key instead of falling back to plaintext.
- **Workspace boundary**: every file request resolves inside the current
  workspace root and is rejected otherwise; reads are capped (2 MiB) and binary
  files are reported, not returned.
- **Preferences + session**: `userData/User/settings.json` (`DesktopSettings`
  at the root, workspace/window state under `session`). Legacy `state.json` is
  migrated once on startup then removed. See `docs/user-data-layout.md`.

`userData/logs/main.log` holds the rolling log (5 MiB, one generation).

## Packaging

`electron-builder.yml`: `appId com.nerve.laji`, targets win `nsis` + `msi`,
mac `dmg`, linux `AppImage` + `deb`. The daemon sidecars are copied per platform
into `resources/bin/`, so build them first:

```bash
cargo build --release -p laji -p lajid     # in Nerve-agent/
cd apps/desktop
npm run rebuild:native
npm run dist:linux        # → release/*.AppImage, release/*.deb
```

`node-pty` is the only runtime dependency besides `electron-updater` (everything
else is bundled), and it is kept out of the asar (`asarUnpack`) so the native
addon is loadable. `npmRebuild: false` keeps electron-builder from running
node-gyp a second time: `npm run rebuild:native` already did it and reports a
missing toolchain with the fix for the platform, while a failure there only costs
the integrated terminal.

Building on WSL against `/mnt/...` can hit `EACCES: permission denied, unlink …
app.asar` (the Windows side keeps a handle on freshly written `.asar` files). Put
the output on the Linux filesystem in that case:

```bash
npx electron-builder --linux -c.directories.output="$HOME/laji-desktop-release"
```

## Windows: build and install

`scripts/build-windows.ps1` is the Windows entry point. It exists because two
things cannot happen in the repository checkout:

1. the Windows daemon binaries are cross-compiled inside WSL
   (`scripts/cross-check-windows.sh --build`, llvm-mingw, target
   `x86_64-pc-windows-gnullvm`) since the host has no MSVC or mingw toolchain;
2. the checkout carries a Linux `node_modules` (installed from WSL) and npm
   workspaces cannot install elsewhere, so `npm ci` there would replace it with
   win32 binaries. The script therefore copies the workspaces root, the shared
   package, the extension and this app to `%LOCALAPPDATA%\laji-build`
   (excluding `node_modules`, `dist`, `release`, `target`), installs and packages
   there, and copies the artifacts back to `release\win\`.

```powershell
cd Nerve-agent\apps\desktop
powershell -ExecutionPolicy Bypass -File scripts\build-windows.ps1
#   -SkipCross         reuse target\x86_64-pc-windows-gnullvm\release\*.exe
#   -SkipInstall       reuse the node_modules in the build root
#   -Targets nsis      one target only (default: nsis msi)
#   -BuildRoot <dir>   another build root
#   -UpdateUrl <url>   NERVE_UPDATE_URL for this build
#   -Registry <url>    npm registry (default: the public one, which is where
#                      package-lock.json's `resolved` URLs point)
```

Steps: cross-compile → sync sources → `npm ci` → `npm run build` → `npm run icon`
→ `npm run rebuild:native` → `electron-builder --win nsis msi` → verify that
`resources\bin\laji[d].exe` really landed in the packaged app → copy the
artifacts back and print sizes and SHA256.

![Windows home view](docs/screenshots/windows-home.png)

![A run without model credentials fails with model_error](docs/screenshots/windows-run-model-error.png)

Artifacts (`release\win\`):

| File | Contents |
|------|----------|
| `Laji Setup <version>.exe` | NSIS installer: per-user by default, install directory selectable, desktop and Start-menu shortcuts, optional "add laji to PATH" |
| `Laji-<version>-x64.msi` | MSI for managed deployments (per-user, same shortcuts) |
| `Laji Setup <version>.exe.blockmap` | Differential-update map, consumed by electron-updater |
| `latest.yml` | Update feed manifest (only useful with a real `NERVE_UPDATE_URL`) |

Installer switches (NSIS):

```powershell
"Laji Setup 0.1.0.exe" /S /D=C:\Tools\NerveAgent   # silent, explicit directory
"Laji Setup 0.1.0.exe" /S /AddToPath=1             # silent, also put the CLI on PATH
"C:\Tools\NerveAgent\Uninstall Laji.exe" /S        # silent uninstall
```

`/D=` must be the last switch and unquoted (NSIS rule). The PATH entry points at
`<install dir>\resources\bin`, is written to the current user's `Path` by
`resources\laji-path.ps1` and is removed again on uninstall; already open
terminals keep their old `PATH`.

What the installers leave behind, and what they do not:

- installed files under the chosen directory, shortcuts, and an entry in
  Apps & features (uninstalling removes all three);
- `%LOCALAPPDATA%\laji\` (daemon state, `run\daemon.endpoint`) and
  `%APPDATA%\Laji\` (`state.json`, `secrets.bin`, logs) survive an
  uninstall on purpose: they hold runs, spaces and the encrypted API key. The
  endpoint and pid files disappear when the daemon stops.

### Signing

Nothing here references a certificate, so the artifacts are unsigned:
SmartScreen shows "Windows protected your PC" (More info → Run anyway) until a
binary earns reputation, and the MSI reports an unknown publisher. With an
Authenticode certificate (`.pfx`), set before packaging:

```powershell
$env:CSC_LINK = "C:\path\to\cert.pfx"      # or a base64 string
$env:CSC_KEY_PASSWORD = "<password>"
```

electron-builder then signs `Laji.exe`, the installers and the bundled
`.exe` sidecars. An EV certificate (or an Azure Trusted Signing account) removes
the SmartScreen prompt immediately; an OV certificate only shortens it.

### Auto-update

Updates use `electron-updater` against the `generic` provider; the URL comes from
`NERVE_UPDATE_URL` at build time (`publish.url = ${env.NERVE_UPDATE_URL}/${os}`).
The build scripts default it to `https://updates.example.invalid/laji`,
which `src/main/updater.ts` recognises — it then disables updates and shows the
reason in Settings instead of failing at runtime. The same happens for an empty
or relative URL.

To publish updates:

1. build with the real base URL, e.g.
   `-UpdateUrl https://downloads.example.com/laji`;
2. upload the whole `release\win\` set — installer, `.blockmap` and `latest.yml`
   — to `<base URL>/win/` (electron-updater appends `${os}`; macOS reads
   `latest-mac.yml`, Linux `latest-linux.yml`);
3. keep the file names electron-builder produced: `latest.yml` references the
   installer by name, size and sha512, and the `.blockmap` is what makes
   differential downloads work;
4. bump `version` in `package.json` for every release. The app checks on start
   and downloads in the background (`autoDownload`), then installs on quit or
   when the user confirms in Settings.

## macOS: build and install

`scripts/pack/pack-mac.sh` builds the dmg (`--with-code` to embed Laji Code,
`--x64` / `--arm64` / `--both` for the arch; the header of the script documents
the rest). `scripts/pack/install-mac.sh` installs the newest dmg:

```bash
bash scripts/pack/pack-mac.sh --arm64
bash scripts/pack/install-mac.sh
```

The dmg is signed ad-hoc (`codesign -dv` reports `Signature=adhoc` and no
TeamIdentifier) and not notarized, so Gatekeeper blocks the first launch of a copy
that arrived through a download or IM with 「移到废纸篓 / 完成」 — on Apple Silicon
an ad-hoc bundle carrying `com.apple.quarantine` fails validation exactly like a
damaged one, and that dialog offers no Open button, so 右键 → 打开 does not help.
The install script copies with `ditto` and clears the flag; doing it by hand after
dragging the app over works too:

```bash
xattr -dr com.apple.quarantine "/Applications/Laji Agent.app"
```

A Developer ID certificate plus notarization is what removes the prompt for
everyone; `scripts/pack/mac-sign-identity.sh` only stabilises the Squirrel update
requirement (see "Auto-update"), not the Gatekeeper verdict.

## Keyboard

| Shortcut | Action |
|----------|--------|
| Ctrl/Cmd+N | New task |
| Ctrl/Cmd+K | Command palette (spaces, sessions, commands) |
| Ctrl/Cmd+, | Settings |
| Ctrl/Cmd+B | Toggle sidebar |
| Ctrl/Cmd+J | Toggle right panel |
| Esc | Stop the running task |
| Enter / Shift+Enter | Send / newline |
| `@` | Workspace file picker |

## Known limitations

- The integrated terminal needs `node-pty` compiled for the Electron ABI
  (`npm run rebuild:native`; Linux requires `python3 make g++`). Without it the
  terminal tab shows the loader error and the platform-specific fix instead of
  failing silently.
- The Monaco panel is a read-only viewer: no language services (TypeScript /
  JSON / CSS workers are not bundled), so no diagnostics or completions. JSON and
  diff files render as plain text because those grammars are not part of the
  imported set.
- A file opened from a `FilesChanged` card is shown as a diff against the run's
  checkpoint (`GetCheckpointFile`); when that snapshot is unusable (path not
  snapshotted, larger than the daemon's 4 MiB snapshot limit, binary, or an older
  daemon without the RPC) the file opens without a diff and the reason is logged.
  Approval previews still diff the current content against the proposed content.
- One window per app instance: a second launch focuses the existing window
  (single-instance lock). Workspaces are switched inside the window.
- The Windows installers are unsigned, so SmartScreen warns on first run and the
  MSI shows an unknown publisher (see "Signing").
- The Windows build is x64 only; there is no arm64 artifact.
- Sub-agent approvals are answered in a modal dialog: the parent timeline shows
  the sub-agent card, not the child's tool cards.
