// Watches `mcp-custom.json` so edits made outside the MCP page (agent `write_file`, a text
// editor) reach config.toml and the running daemon without a manual save.
// The parent directory is watched because writers commonly replace the file via rename.

import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { McpCustomStore, McpExternalEditResult } from "./mcp-custom-store";

/** Quiet period after the last fs event before the file is read; absorbs multi-chunk writes. */
const DEFAULT_DEBOUNCE_MS = 300;

export interface McpCustomWatcherOptions {
  store: McpCustomStore;
  /** Called after config.toml changed; expected to hot-reload the daemon. */
  onSynced: (result: McpExternalEditResult) => Promise<void>;
  /** Called when some entries failed validation and were left out of config.toml. */
  onInvalid?: (errors: McpExternalEditResult["errors"]) => void;
  log: Logger;
  debounceMs?: number;
}

export interface McpCustomWatcher {
  dispose(): void;
}

export function watchMcpCustomStore(opts: McpCustomWatcherOptions): McpCustomWatcher {
  const { store, log } = opts;
  const dir = path.dirname(store.file);
  const base = path.basename(store.file);
  const debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;

  fs.mkdirSync(dir, { recursive: true });
  store.primeBaseline();

  let timer: NodeJS.Timeout | null = null;
  // Serialises reconcile + reload so overlapping edits cannot interleave config.toml writes.
  let running: Promise<void> = Promise.resolve();

  const reconcile = async (): Promise<void> => {
    let result: McpExternalEditResult | null;
    try {
      result = store.reconcileExternalEdit();
    } catch (e) {
      log.warn(`mcp-custom.json sync failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (result === null) return;
    for (const err of result.errors) {
      log.warn(`mcp-custom.json entry "${err.name}" skipped: ${err.message}`);
    }
    if (result.errors.length > 0) opts.onInvalid?.(result.errors);
    if (result.synced.length === 0 && result.removed.length === 0) return;
    log.info(`mcp-custom.json external edit: synced=[${result.synced.join(",")}] removed=[${result.removed.join(",")}]`);
    await opts.onSynced(result);
  };

  const schedule = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      running = running.then(reconcile, reconcile);
    }, debounceMs);
  };

  const watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
    // Some platforms omit the filename; treat that as a possible change.
    if (filename === null || filename === base) schedule();
  });
  watcher.on("error", (e) => log.warn(`mcp-custom.json watcher error: ${e.message}`));

  return {
    dispose(): void {
      if (timer) clearTimeout(timer);
      timer = null;
      watcher.close();
    },
  };
}
