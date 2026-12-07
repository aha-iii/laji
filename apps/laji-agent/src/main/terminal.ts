// Integrated terminal backend: one `node-pty` process per renderer tab. node-pty
// is a native addon compiled against the Electron ABI (`npm run rebuild:native`);
// when it cannot be loaded the create call returns the loader error plus the
// platform-specific fix instead of failing silently.

import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { TerminalCreateResult, TerminalProfilesView } from "../shared/desktop-messages";
import { API_KEY_ENV } from "./daemon";
import { listTerminalProfiles, resolveTerminalProfile } from "./terminal-profiles";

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

export { defaultShell, listTerminalProfiles, resolveTerminalProfile } from "./terminal-profiles";
export type { TerminalProfile } from "./terminal-profiles";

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

/**
 * node-pty spawns shells through `spawn-helper` on macOS/Linux, and the npm tarball
 * ships that binary without its exec bit (mode 644). `posix_spawn` then fails with a
 * bare "posix_spawnp failed" and the panel can only say "terminal unavailable".
 * Restore 0755 on every helper it could load from; the packaged app carries the same
 * 644 copy, so this also repairs installations that shipped broken.
 */
export function ensureSpawnHelperExecutable(ptyRoot: string, force = false): string[] {
  const helpers = [path.join(ptyRoot, "build", "Release", "spawn-helper")];
  try {
    for (const dir of fs.readdirSync(path.join(ptyRoot, "prebuilds"))) {
      helpers.push(path.join(ptyRoot, "prebuilds", dir, "spawn-helper"));
    }
  } catch {
    // No prebuilds directory: the addon was built from source into build/Release.
  }
  const fixed: string[] = [];
  for (const file of helpers) {
    try {
      if (!force && (fs.statSync(file).mode & 0o111) !== 0) continue;
      fs.chmodSync(file, 0o755);
      fixed.push(file);
    } catch {
      // Absent for this platform/arch (or read-only install): nothing to repair.
    }
  }
  return fixed;
}

/** node-pty package root, mapped out of the asar: the helper runs from `app.asar.unpacked`. */
export function nodePtyRoot(): string | null {
  try {
    const entry: string = require.resolve("node-pty");
    const unpacked = entry.split(`${path.sep}app.asar${path.sep}`).join(`${path.sep}app.asar.unpacked${path.sep}`);
    return path.resolve(path.dirname(unpacked), "..");
  } catch {
    return null;
  }
}

/** True for the permission failure a 644 `spawn-helper` produces. */
function isSpawnHelperFailure(message: string): boolean {
  return /posix_spawn|spawn-helper|Permission denied|EACCES/i.test(message);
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

  profiles(): TerminalProfilesView {
    return listTerminalProfiles();
  }

  create(cwd: string, cols: number, rows: number, profileId?: string): TerminalCreateResult {
    const mod = this.load();
    if (!mod) {
      return { ok: false, error: this.loadError ?? "node-pty unavailable", hint: nativeBuildHint() };
    }
    const profile = resolveTerminalProfile(profileId);
    const id = `t${(this.seq += 1)}`;
    this.healSpawnHelper(false);
    const spawn = () =>
      mod.spawn(profile.file, profile.args, {
        name: "xterm-256color",
        cols: Math.max(2, cols),
        rows: Math.max(1, rows),
        cwd,
        env: terminalEnv(),
      });
    let proc: PtyProcess;
    try {
      proc = spawn();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // First click on a freshly installed app: the helper on disk is still 0644.
      if (!isSpawnHelperFailure(msg) || this.healSpawnHelper(true) === 0) {
        this.log.error(`terminal spawn failed (${profile.file}): ${msg}`);
        return { ok: false, error: `cannot start ${profile.label}: ${msg}`, hint: "check that the shell exists and the workspace directory is readable" };
      }
      try {
        proc = spawn();
      } catch (retry) {
        const retryMsg = retry instanceof Error ? retry.message : String(retry);
        this.log.error(`terminal spawn failed (${profile.file}): ${retryMsg}`);
        return { ok: false, error: `cannot start ${profile.label}: ${retryMsg}`, hint: "check that the shell exists and the workspace directory is readable" };
      }
    }
    this.ptys.set(id, proc);
    proc.onData((data) => this.events.onData(id, data));
    proc.onExit(({ exitCode }) => {
      this.ptys.delete(id);
      this.events.onExit(id, exitCode);
    });
    this.log.info(`terminal ${id} started: ${profile.label} (${profile.file}, pid ${proc.pid}) in ${cwd}`);
    return { ok: true, id, shell: profile.label, profileId: profile.id };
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

  /** Repair a helper that lost its exec bit; returns how many files were chmodded. */
  private healSpawnHelper(force: boolean): number {
    if (process.platform === "win32") return 0;
    const root = nodePtyRoot();
    if (!root) return 0;
    const fixed = ensureSpawnHelperExecutable(root, force);
    if (fixed.length > 0) this.log.warn(`terminal spawn-helper was not executable, chmod 0755: ${fixed.join(", ")}`);
    return fixed.length;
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
