// Integrated terminal backend: one `node-pty` process per renderer tab. node-pty
// is a native addon compiled against the Electron ABI (`npm run rebuild:native`);
// when it cannot be loaded the create call returns the loader error plus the
// platform-specific fix instead of failing silently.

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { TerminalCreateResult } from "../shared/desktop-messages";
import { API_KEY_ENV } from "./daemon";

interface PtyProcess {
  pid: number;
  onData(cb: (data: string) => void): { dispose(): void };
  onExit(cb: (e: { exitCode: number }) => void): { dispose(): void };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

interface PtyModule {
  spawn(file: string, args: string[] | string, options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }): PtyProcess;
}

/** Shell per platform: PowerShell on Windows, `$SHELL` (else `/bin/sh`) elsewhere. */
export function defaultShell(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): { file: string; args: string[] } {
  if (platform === "win32") {
    return { file: "powershell.exe", args: ["-NoLogo"] };
  }
  const shell = env.SHELL && env.SHELL !== "" ? env.SHELL : "/bin/sh";
  return { file: shell, args: ["-l"] };
}

/** Environment for the shell: inherited, minus the model credential injected for the daemon and with a TERM set. */
export function terminalEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || k === API_KEY_ENV) continue;
    out[k] = v;
  }
  if (!out.TERM) out.TERM = "xterm-256color";
  out.TERM_PROGRAM = "laji-desktop";
  return out;
}

/** Install hint shown next to the loader error. */
export function nativeBuildHint(platform: NodeJS.Platform = process.platform): string {
  const rebuild = "cd apps/desktop && npm run rebuild:native";
  switch (platform) {
    case "linux":
      return `node-pty needs python3, make and g++ (Debian/Ubuntu: sudo apt install -y python3 make g++), then: ${rebuild}`;
    case "win32":
      return `node-pty needs the Visual Studio Build Tools (C++ workload) and Python 3, then: ${rebuild}`;
    case "darwin":
      return `node-pty needs the Xcode command line tools (xcode-select --install), then: ${rebuild}`;
    default:
      return rebuild;
  }
}

export interface TerminalEvents {
  onData(id: string, data: string): void;
  onExit(id: string, exitCode: number): void;
}

export class TerminalManager {
  private readonly ptys = new Map<string, PtyProcess>();
  private pty: PtyModule | null | undefined;
  private loadError: string | null = null;
  private seq = 0;

  constructor(
    private readonly events: TerminalEvents,
    private readonly log: Logger,
  ) {}

  create(cwd: string, cols: number, rows: number): TerminalCreateResult {
    const mod = this.load();
    if (!mod) {
      return { ok: false, error: this.loadError ?? "node-pty unavailable", hint: nativeBuildHint() };
    }
    const shell = defaultShell();
    const id = `t${(this.seq += 1)}`;
    let proc: PtyProcess;
    try {
      proc = mod.spawn(shell.file, shell.args, {
        name: "xterm-256color",
        cols: Math.max(2, cols),
        rows: Math.max(1, rows),
        cwd,
        env: terminalEnv(),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.error(`terminal spawn failed (${shell.file}): ${msg}`);
      return { ok: false, error: `cannot start ${shell.file}: ${msg}`, hint: "check that the shell exists and the workspace directory is readable" };
    }
    this.ptys.set(id, proc);
    proc.onData((data) => this.events.onData(id, data));
    proc.onExit(({ exitCode }) => {
      this.ptys.delete(id);
      this.events.onExit(id, exitCode);
    });
    this.log.info(`terminal ${id} started: ${shell.file} (pid ${proc.pid}) in ${cwd}`);
    return { ok: true, id, shell: shell.file };
  }

  write(id: string, data: string): void {
    this.ptys.get(id)?.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    const p = this.ptys.get(id);
    if (!p) return;
    try {
      p.resize(Math.max(2, cols), Math.max(1, rows));
    } catch (e) {
      this.log.warn(`terminal ${id} resize failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  kill(id: string): void {
    const p = this.ptys.get(id);
    if (!p) return;
    this.ptys.delete(id);
    p.kill();
  }

  disposeAll(): void {
    for (const [id, p] of this.ptys) {
      try {
        p.kill();
      } catch (e) {
        this.log.warn(`terminal ${id} kill failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    this.ptys.clear();
  }

  private load(): PtyModule | null {
    if (this.pty !== undefined) return this.pty;
    try {
      // Lazy: the addon is optional at runtime and must not block app start when the ABI does not match.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      this.pty = require("node-pty") as PtyModule;
    } catch (e) {
      this.loadError = e instanceof Error ? e.message : String(e);
      this.log.error(`node-pty could not be loaded: ${this.loadError}. ${nativeBuildHint()}`);
      this.pty = null;
    }
    return this.pty;
  }
}
