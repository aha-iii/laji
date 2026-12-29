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
//   3. A write never makes the file poorer. Rows the file already holds for a *finished* turn the
//      incoming state has not read yet are carried over (see `withCarriedRows`). Without this every
//      reopen writes the daemon's summary-only seed over the content earlier runs read, so a long
//      session is re-read from `run_events` on every open — and until that finishes the pane grows
//      turn by turn instead of painting statically. Carried rows came out of a daemon-confirmed
//      write (rule 2) and only apply to finished turns, whose stored rows cannot change.
//      A carried row is the **whole display row**, not just `items`/`lastSeq`: see `CarriedRow`.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";
import { isTerminalStatus } from "@laji/client-core/shared/events";
import type { ConversationState, RunItem, RunView } from "@laji/client-core/shared/model";
import { normalizeConversationState } from "@laji/client-core/shared/reducer";

import { workspaceKey } from "../../shared/run-list";

/** Coalescing window for disk writes; a streaming run mutates the timeline continuously. */
const CACHE_FLUSH_DEBOUNCE_MS = 300;

export interface TimelineCacheRecord {
  /**
   * 3 = `ToolItem` 新增 `progressSteps`，保存多步工具（如 `computer_use`）的完整进度步骤。
   *
   * v2 的缓存文件里 `ToolItem` 只有最新一条 `progressDetail`，且 `lastSeq` 已到终值——
   * 若继续沿用，重放的 `tool_progress` 会被 `ev.seq <= run.lastSeq` 去重挡掉，历史步骤永远补不回来。
   * 所以旧文件直接作废、由 daemon 从 `seq = 0` 重读一遍。
   */
  version: 3;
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

/**
 * 一份会话缓存（写入文件、贴进首屏）的体积预算：实测没有真实预算时单个会话的缓存涨到 96 MB，
 * 上屏时变成 100 MB 的快照帧，序列化与解析要好几秒——那才是屏幕上「历史还是没出来」的真身。
 * 从最新一轮往回留；更早的轮次回到「没读」的状态，由 daemon 按需补。
 */
export const CACHE_MAX_BYTES = 8 * 1024 * 1024;

/**
 * 搬进新骨架行的一份旧行内容。
 *
 * 不能只搬 `items`/`lastSeq`：`RunSummary` 不带附件，而能重新补回展示路径的 `media_attached`
 * 事件又被搬过来的 `lastSeq` 按 seq 去重挡掉（`applyRunEvent` 的 `ev.seq <= run.lastSeq`）。
 * 实测：暂停后带图「继续」的那一轮，重开会话后行里 `explicitPaths: []` 而 `lastSeq` 已是终值——
 * 图既不在行里，也没有事件能再补回来，折叠框里就只剩文字。
 */
type CarriedRow = {
  items: RunItem[];
  lastSeq: number;
  explicitPaths: string[];
  openFilesCount: number;
  selection: RunView["selection"];
};

const rowsBytes = (run: { items: readonly unknown[] }): number =>
  // 不缓存：`runId:lastSeq` 并不能保证内容不变（同一轮被重建、行被替换），一份陈旧的体积会让预算
  // 静默失效（写出来的东西比预期大）。写盘本身已经序列化过一次，这里多一遍是可以接受的代价。
  JSON.stringify(run.items).length;

/**
 * 把一份缓存压进预算：从最新一轮往回留，超出的轮次只留摘要（行置空、`lastSeq` 归零），
 * 这样它们又变回「没读的历史」，由 daemon 按需补——而不是把整场会话塞进一帧。
 */
export function capConversationForCache(
  conversation: ConversationState,
  maxBytes: number = CACHE_MAX_BYTES,
): ConversationState {
  let bytes = 0;
  let dropped = 0;
  const runs = [...conversation.runs];
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const run = runs[i]!;
    if (run.items.length === 0) continue;
    const size = rowsBytes(run);
    if (bytes + size > maxBytes) {
      runs[i] = { ...run, items: [], lastSeq: 0 };
      dropped += 1;
      continue;
    }
    bytes += size;
  }
  return dropped === 0 ? conversation : normalizeConversationState({ ...conversation, runs });
}

function isEnoent(e: unknown): boolean {
  return typeof e === "object" && e !== null && "code" in e && (e as NodeJS.ErrnoException).code === "ENOENT";
}

export class TimelineCacheStore {
  /** One in-flight write per destination file — avoids shared `.tmp` rename races. */
  private readonly writeTail = new Map<string, Promise<number>>();
  /**
   * Last serialized payload per destination file. The cache is an optimistic-first-paint
   * mirror (see file header): re-writing byte-identical content is pure waste, which is
   * exactly what a streaming run does on every 300ms tick. Capped so giant sessions do
   * not double the renderer's memory just to save one write.
   */
  private static readonly SKIP_WRITE_MAX_BYTES = 8 * 1024 * 1024;
  /**
   * Rows held back from the file so a later, poorer write can be merged with them (rule 3). Bounded
   * by row count, not bytes: a turn's rows are exactly what a fast open is for, and a session whose
   * rows exceed this is one where holding them in memory costs more than the read it saves.
   */
  private static readonly CARRY_MAX_ROWS = 8192;
  private readonly lastWritten = new Map<string, string>();
  private readonly carriedRows = new Map<string, Map<string, CarriedRow>>();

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
      if (parsed.version !== 3 || parsed.sessionRootRunId !== sessionRootRunId) return null;
      const conversation = normalizeConversationState(parsed.conversation);
      this.rememberRows(file, conversation);
      return {
        ...parsed,
        conversation,
      };
    } catch {
      return null;
    }
  }

  async write(
    logicalWorkspaceKey: string,
    sessionRootRunId: string,
    conversation: ConversationState,
  ): Promise<number> {
    const file = this.filePath(logicalWorkspaceKey, sessionRootRunId);
    const prev = this.writeTail.get(file) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => this.writeOnce(logicalWorkspaceKey, sessionRootRunId, conversation));
    this.writeTail.set(file, next);
    try {
      return await next;
    } finally {
      if (this.writeTail.get(file) === next) this.writeTail.delete(file);
    }
  }

  private async writeOnce(
    logicalWorkspaceKey: string,
    sessionRootRunId: string,
    conversation: ConversationState,
  ): Promise<number> {
    const file = this.filePath(logicalWorkspaceKey, sessionRootRunId);
    const merged = this.withCarriedRows(file, capConversationForCache(conversation));
    const record: TimelineCacheRecord = {
      version: 3,
      sessionRootRunId,
      workspaceKey: workspaceKey(logicalWorkspaceKey),
      conversation: merged,
      savedAtMs: Date.now(),
    };
    const payload = JSON.stringify(record);
    // 内容没变就跳过磁盘写（流式 run 的每个 tick 都会 schedule，大部分内容相同）。
    // 只有 payload 超过上限才放弃记忆，避免大会话长期占双倍内存。
    if (payload.length <= TimelineCacheStore.SKIP_WRITE_MAX_BYTES && this.lastWritten.get(file) === payload) {
      return payload.length;
    }
    const dir = path.join(this.rootDir, diskDirForWorkspace(logicalWorkspaceKey));
    await mkdir(dir, { recursive: true });
    const tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(tmp, payload, "utf8");
    await this.atomicReplace(tmp, file);
    this.rememberRows(file, merged);
    if (payload.length <= TimelineCacheStore.SKIP_WRITE_MAX_BYTES) {
      this.lastWritten.set(file, payload);
    } else {
      this.lastWritten.delete(file);
    }
    return payload.length;
  }

  /**
   * Remember the rows a written file holds, so a later write of a poorer state can be merged with
   * them instead of shrinking the file (rule 3). Only finished turns qualify: their stored rows are
   * immutable, and a turn still executing must never inherit an older row set.
   */
  private rememberRows(file: string, conversation: ConversationState): void {
    const carry = new Map<string, CarriedRow>();
    for (const run of capConversationForCache(conversation).runs) {
      if (run.items.length === 0 || run.lastSeq === 0) continue;
      if (!isTerminalStatus(run.status)) continue;
      carry.set(run.runId, {
        items: run.items,
        lastSeq: run.lastSeq,
        explicitPaths: run.explicitPaths,
        openFilesCount: run.openFilesCount,
        selection: run.selection,
      });
    }
    if (carry.size === 0) {
      this.carriedRows.delete(file);
      return;
    }
    this.carriedRows.set(file, carry);
  }

  /**
   * Fill in rows for finished turns this state has not read yet — the shape a reopen starts from,
   * where the daemon only supplied run summaries. Anything the incoming state already knows wins,
   * so a daemon-confirmed row set can never be replaced by an older one.
   */
  private withCarriedRows(file: string, conversation: ConversationState): ConversationState {
    const carry = this.carriedRows.get(file);
    if (!carry || carry.size === 0) return normalizeConversationState(conversation);
    let filled = 0;
    const runs = conversation.runs.map((run) => {
      if (!run.replay || run.lastSeq !== 0 || run.items.length > 0) return run;
      if (!isTerminalStatus(run.status)) return run;
      const row = carry.get(run.runId);
      if (!row) return run;
      filled += 1;
      return {
        ...run,
        items: row.items,
        lastSeq: row.lastSeq,
        explicitPaths: row.explicitPaths,
        openFilesCount: row.openFilesCount,
        selection: row.selection,
      };
    });
    if (filled === 0) return normalizeConversationState(conversation);
    return normalizeConversationState({ ...conversation, runs });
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
    this.lastWritten.delete(file);
    this.carriedRows.delete(file);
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
  /**
   * Last observed payload size per session, used to back off the flush interval:
   * the disk mirror exists for optimistic first paint only, so large sessions can
   * safely flush every few seconds instead of re-stringify + re-write every 300ms.
   * Learned from actual write sizes — no extra serialization in `schedule`.
   */
  private readonly lastSize = new Map<string, number>();
  /** Backoff ladder: >=256KB → 600ms, >=512KB → 1.2s, >=1MB → 2.4s, >=2MB → 4.8s. */
  private static readonly SIZE_STEP_BYTES = 256 * 1024;
  private static readonly MAX_BACKOFF_MULTIPLIER = 16;

  constructor(
    private readonly store: TimelineCacheStore,
    private readonly log: Logger,
    private readonly debounceMs: number = CACHE_FLUSH_DEBOUNCE_MS,
  ) {}

  private delayFor(sessionRootRunId: string): number {
    const size = this.lastSize.get(sessionRootRunId) ?? 0;
    const steps = Math.min(
      Math.ceil(size / TimelineCacheWriter.SIZE_STEP_BYTES),
      TimelineCacheWriter.MAX_BACKOFF_MULTIPLIER,
    );
    return this.debounceMs * Math.max(1, steps);
  }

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
    // 退避时长取当前 pending 里最大那场的档位；timer 只建一次，flush 后重新评估。
    let delay = this.debounceMs;
    for (const id of this.pending.keys()) {
      delay = Math.max(delay, this.delayFor(id));
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, delay);
  }

  async flush(): Promise<void> {
    const batch = [...this.pending.entries()];
    this.pending.clear();
    for (const [sessionRootRunId, { workspaceRoot, conversation }] of batch) {
      try {
        const bytes = await this.store.write(workspaceKey(workspaceRoot), sessionRootRunId, conversation);
        this.lastSize.set(sessionRootRunId, bytes);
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
