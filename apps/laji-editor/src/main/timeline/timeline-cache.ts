// Disk mirror of a session timeline: optimistic first paint only.
//
// Role in the layering (see ./contract.ts): L3. A reopened session paints these rows into a
// `loading` frame so the pane is not blank while the daemon replay runs, and the replay then
// replaces them wholesale.
//
// Two rules keep this from becoming a second source of truth:
//   1. Reads may only ever produce a `loading` frame — `readyFrame()` refuses cache origin,
//      and the registry marks such entries `fromCache`.
//   2. Writes only accept timelines the daemon confirmed (`origin` daemon/live). Writing back
//      cache-painted rows would let one bad file survive every restart.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";
import type { ConversationState } from "@laji/client-core/shared/model";
import { normalizeConversationState } from "@laji/client-core/shared/reducer";

import { workspaceKey } from "../../shared/run-list";

/** Coalescing window for disk writes; a streaming run mutates the timeline continuously. */
const CACHE_FLUSH_DEBOUNCE_MS = 300;

export interface TimelineCacheRecord {
  version: 1;
  sessionRootRunId: string;
  /** Logical workspace identity (`workspaceKey`); not a filesystem path segment. */
  workspaceKey: string;
  conversation: ConversationState;
  savedAtMs: number;
}

/** Stable directory name under `timeline-cache/`; avoids Windows `d:` in folder names. */
function diskDirForWorkspace(logicalWorkspaceKey: string): string {
  const canonical = workspaceKey(logicalWorkspaceKey);
  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 32);
}

function isEnoent(e: unknown): boolean {
  return typeof e === "object" && e !== null && "code" in e && (e as NodeJS.ErrnoException).code === "ENOENT";
}

export class TimelineCacheStore {
  /** One in-flight write per destination file — avoids shared `.tmp` rename races. */
  private readonly writeTail = new Map<string, Promise<void>>();

  constructor(private readonly rootDir: string) {}

  private filePath(logicalWorkspaceKey: string, sessionRootRunId: string): string {
    const safeRoot = sessionRootRunId.replace(/[^a-zA-Z0-9._-]+/g, "_");
    return path.join(this.rootDir, diskDirForWorkspace(logicalWorkspaceKey), `${safeRoot}.json`);
  }

  /** Returns null for any unreadable / mismatched / corrupt file: the caller replays instead. */
  async read(logicalWorkspaceKey: string, sessionRootRunId: string): Promise<TimelineCacheRecord | null> {
    const file = this.filePath(logicalWorkspaceKey, sessionRootRunId);
    try {
      const raw = await readFile(file, "utf8");
      const parsed = JSON.parse(raw) as TimelineCacheRecord;
      if (parsed.version !== 1 || parsed.sessionRootRunId !== sessionRootRunId) return null;
      return {
        ...parsed,
        conversation: normalizeConversationState(parsed.conversation),
      };
    } catch {
      return null;
    }
  }

  async write(
    logicalWorkspaceKey: string,
    sessionRootRunId: string,
    conversation: ConversationState,
  ): Promise<void> {
    const file = this.filePath(logicalWorkspaceKey, sessionRootRunId);
    const prev = this.writeTail.get(file) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => this.writeOnce(logicalWorkspaceKey, sessionRootRunId, conversation));
    this.writeTail.set(file, next);
    try {
      await next;
    } finally {
      if (this.writeTail.get(file) === next) this.writeTail.delete(file);
    }
  }

  private async writeOnce(
    logicalWorkspaceKey: string,
    sessionRootRunId: string,
    conversation: ConversationState,
  ): Promise<void> {
    const dir = path.join(this.rootDir, diskDirForWorkspace(logicalWorkspaceKey));
    await mkdir(dir, { recursive: true });
    const record: TimelineCacheRecord = {
      version: 1,
      sessionRootRunId,
      workspaceKey: workspaceKey(logicalWorkspaceKey),
      conversation: normalizeConversationState(conversation),
      savedAtMs: Date.now(),
    };
    const file = this.filePath(logicalWorkspaceKey, sessionRootRunId);
    const tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(record), "utf8");
    await this.atomicReplace(tmp, file);
  }

  /** Rename temp into place; Windows may require removing an existing target first. */
  private async atomicReplace(tmp: string, file: string): Promise<void> {
    try {
      await rename(tmp, file);
    } catch (e) {
      if (process.platform === "win32") {
        try {
          await unlink(file);
        } catch (unlinkErr) {
          if (!isEnoent(unlinkErr)) throw unlinkErr;
        }
        await rename(tmp, file);
        return;
      }
      await unlink(tmp).catch(() => undefined);
      throw e;
    }
  }

  async delete(logicalWorkspaceKey: string, sessionRootRunId: string): Promise<void> {
    const file = this.filePath(logicalWorkspaceKey, sessionRootRunId);
    try {
      await unlink(file);
    } catch {
      // missing cache is fine
    }
  }
}

/**
 * Debounced, origin-gated writer. The controller calls `schedule` on every timeline mutation;
 * only daemon-confirmed timelines reach disk, and only one write per session is in flight.
 */
export class TimelineCacheWriter {
  private readonly pending = new Map<string, { workspaceRoot: string; conversation: ConversationState }>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly store: TimelineCacheStore,
    private readonly log: Logger,
    private readonly debounceMs: number = CACHE_FLUSH_DEBOUNCE_MS,
  ) {}

  /**
   * Queue a write. `fromCache` timelines are dropped: re-persisting rows that were themselves
   * painted from disk would keep a stale or corrupt cache alive across restarts forever.
   */
  schedule(
    workspaceRoot: string,
    sessionRootRunId: string,
    conversation: ConversationState,
    opts: { fromCache: boolean },
  ): void {
    if (opts.fromCache) return;
    if (normalizeConversationState(conversation).runs.length === 0) return;
    this.pending.set(sessionRootRunId, { workspaceRoot, conversation });
    if (this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.debounceMs);
  }

  async flush(): Promise<void> {
    const batch = [...this.pending.entries()];
    this.pending.clear();
    for (const [sessionRootRunId, { workspaceRoot, conversation }] of batch) {
      try {
        await this.store.write(workspaceKey(workspaceRoot), sessionRootRunId, conversation);
      } catch (e) {
        // A cache write failure must stay cosmetic; the daemon log remains authoritative.
        this.log.warn(`timeline cache write failed for ${sessionRootRunId}: ${String(e)}`);
      }
    }
  }

  dispose(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending.clear();
  }
}
