// Daemon `config.toml` access for the MCP page: locate the file the way the
// daemon does (`laji_core::config::config_file_path`), back it up and
// rewrite only the `[[mcp.servers]]` block concerned (shared/mcp-config.ts).
// The daemon reads the file at start, so every write is followed by a
// "restart daemon" prompt in the UI.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { McpConfigView, McpConfigWriteResult } from "../shared/desktop-messages";
import type { McpServerForm } from "../shared/mcp-config";
import { listMcpServerNames, removeMcpServer, upsertMcpServer, validateMcpServerForm } from "../shared/mcp-config";

/**
 * `$LAJI_CONFIG_DIR/config.toml`, else the daemon's data root:
 * `%LOCALAPPDATA%\laji` (`%USERPROFILE%\AppData\Local`, then `%TEMP%`)
 * on Windows, `~/.local/share/laji` elsewhere. Mirrors config.rs; the
 * daemon does not read `~/.config`.
 */
export function daemonConfigPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  const override = env.LAJI_CONFIG_DIR;
  if (override && override !== "") return path.join(override, "config.toml");
  if (platform === "win32") {
    const root = env.LOCALAPPDATA && env.LOCALAPPDATA !== "" ? env.LOCALAPPDATA : env.USERPROFILE && env.USERPROFILE !== "" ? path.join(env.USERPROFILE, "AppData", "Local") : os.tmpdir();
    return path.join(root, "laji", "config.toml");
  }
  return path.join(home, ".local", "share", "laji", "config.toml");
}

export class McpConfigFile {
  constructor(readonly file: string) {}

  read(): McpConfigView {
    const text = readIfExists(this.file);
    return { path: this.file, exists: text !== null, text: text ?? "", names: listMcpServerNames(text ?? "") };
  }

  addServer(form: McpServerForm): McpConfigWriteResult {
    const problem = validateMcpServerForm(form);
    if (problem !== null) throw new Error(`invalid MCP server definition: ${problem}`);
    const current = readIfExists(this.file);
    const { text, replaced } = upsertMcpServer(current ?? "", form);
    const backupPath = this.write(current, text);
    return { path: this.file, backupPath, changed: replaced };
  }

  removeServer(name: string): McpConfigWriteResult {
    const current = readIfExists(this.file);
    if (current === null) return { path: this.file, backupPath: null, changed: false };
    const { text, removed } = removeMcpServer(current, name);
    if (!removed) return { path: this.file, backupPath: null, changed: false };
    const backupPath = this.write(current, text);
    return { path: this.file, backupPath, changed: true };
  }

  /** Backup the previous content to `<file>.bak` (overwritten each time), then replace the file atomically. */
  private write(previous: string | null, next: string): string | null {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    let backupPath: string | null = null;
    if (previous !== null) {
      backupPath = `${this.file}.bak`;
      fs.writeFileSync(backupPath, previous, { mode: 0o600 });
    }
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, next, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    return backupPath;
  }
}

function readIfExists(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}
