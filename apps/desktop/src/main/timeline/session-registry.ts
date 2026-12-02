// In-memory session state: one independent entry per session root, like Codex holding one
// `CodexConversation` per conversation id instead of swapping an "active key" inside a
// single shared timeline.
//
// Deliberately IO-free so it can be unit tested without a daemon: streams and RPCs stay in
// the controller, replay stays in `SessionLoader`. The only mutation allowed here is
// appending a reducer action to the session that owns the run.
//
// Invariants:
//   - a run event is applied to exactly one session, resolved via `runToSession`;
//   - conversations are never merged across sessions and never "best-of" picked;
//   - `focused` decides what is pushed to the renderer, never what is retained.

import type { ConversationState, UiMode } from "@laji/client-core/shared/model";
import { EMPTY_CONVERSATION } from "@laji/client-core/shared/model";
import { activeRun, normalizeConversationState, reduceConversation } from "@laji/client-core/shared/reducer";
import type { ConversationAction } from "@laji/client-core/shared/reducer";

import { conversationBelongsToSession, hasSessionRoot } from "./contract";

/** Retained sessions before the least recently touched inactive one is dropped. */
export const SESSION_REGISTRY_MAX = 32;

/** Load state of one session's timeline; `error` is only set for a failed L0 replay. */
export type SessionLoadState = "loading" | "ready" | "error";

export interface SessionEntry {
  readonly sessionRootRunId: string;
  readonly workspaceRoot: string;
  conversation: ConversationState;
  parentRunId: string | null;
  mode: UiMode;
  modelId: string | null;
  loadState: SessionLoadState;
  error: string | null;
  /** True while rows come from the disk cache and L0 replay has not landed yet. */
  fromCache: boolean;
  touchedAtMs: number;
}

export interface SessionRegistryOptions {
  max?: number;
  now?: () => number;
}

export class SessionRegistry {
  private readonly entries = new Map<string, SessionEntry>();
  /** Every run id (including sub-agent children) → the session root that displays it. */
  private readonly runToSession = new Map<string, string>();
  private readonly max: number;
  private readonly now: () => number;
  private focusedRoot: string | null = null;

  constructor(opts: SessionRegistryOptions = {}) {
    this.max = opts.max ?? SESSION_REGISTRY_MAX;
    this.now = opts.now ?? (() => Date.now());
  }

  get focused(): string | null {
    return this.focusedRoot;
  }

  /** Session shown in the pane; `null` while the composer is on a blank draft. */
  focus(sessionRootRunId: string | null): void {
    this.focusedRoot = sessionRootRunId;
    if (sessionRootRunId !== null) this.touch(sessionRootRunId);
  }

  focusedEntry(): SessionEntry | null {
    return this.focusedRoot === null ? null : (this.entries.get(this.focusedRoot) ?? null);
  }

  get(sessionRootRunId: string): SessionEntry | null {
    return this.entries.get(sessionRootRunId) ?? null;
  }

  has(sessionRootRunId: string): boolean {
    return this.entries.has(sessionRootRunId);
  }

  all(): SessionEntry[] {
    return [...this.entries.values()];
  }

  /** Create (or return) the entry for a session root without touching its timeline. */
  ensure(
    sessionRootRunId: string,
    workspaceRoot: string,
    defaults: { mode: UiMode; modelId: string | null },
  ): SessionEntry {
    const existing = this.entries.get(sessionRootRunId);
    if (existing) {
      existing.touchedAtMs = this.now();
      return existing;
    }
    const entry: SessionEntry = {
      sessionRootRunId,
      workspaceRoot,
      conversation: EMPTY_CONVERSATION,
      parentRunId: null,
      mode: defaults.mode,
      modelId: defaults.modelId,
      loadState: "loading",
      error: null,
      fromCache: false,
      touchedAtMs: this.now(),
    };
    this.entries.set(sessionRootRunId, entry);
    this.runToSession.set(sessionRootRunId, sessionRootRunId);
    this.evict();
    return entry;
  }

  /**
   * Install the result of an L0 replay. The conversation is *replaced*, never merged: the
   * daemon event log is the authority, so anything the cache painted is discarded here.
   */
  commitDaemonLoad(
    sessionRootRunId: string,
    workspaceRoot: string,
    load: { conversation: ConversationState; parentRunId: string | null },
    defaults: { mode: UiMode; modelId: string | null },
  ): SessionEntry {
    const entry = this.ensure(sessionRootRunId, workspaceRoot, defaults);
    entry.conversation = normalizeConversationState(load.conversation);
    entry.parentRunId = load.parentRunId;
    entry.loadState = hasSessionRoot(entry.conversation, sessionRootRunId) ? "ready" : "loading";
    entry.error = null;
    entry.fromCache = false;
    entry.touchedAtMs = this.now();
    this.mapRuns(entry);
    return entry;
  }

  /**
   * Paint disk-cache rows while L0 replay is in flight. Rejected unless the rows plausibly
   * belong to this session, and always marked `fromCache` so no code path can mistake them
   * for truth or let them satisfy a `ready` frame.
   */
  paintCache(
    sessionRootRunId: string,
    workspaceRoot: string,
    conversation: ConversationState,
    defaults: { mode: UiMode; modelId: string | null },
  ): SessionEntry | null {
    const normalized = normalizeConversationState(conversation);
    if (!conversationBelongsToSession(normalized, sessionRootRunId)) return null;
    const entry = this.ensure(sessionRootRunId, workspaceRoot, defaults);
    // A live or already-replayed timeline outranks the cache; never overwrite it.
    if (entry.loadState === "ready" || normalizeConversationState(entry.conversation).runs.length > 0) {
      return entry;
    }
    entry.conversation = normalized;
    entry.loadState = "loading";
    entry.fromCache = true;
    entry.touchedAtMs = this.now();
    this.mapRuns(entry);
    return entry;
  }

  markError(sessionRootRunId: string, error: string): SessionEntry | null {
    const entry = this.entries.get(sessionRootRunId);
    if (!entry) return null;
    entry.loadState = "error";
    entry.error = error;
    entry.touchedAtMs = this.now();
    return entry;
  }

  /**
   * Append a reducer action to the session owning `runId`. Returns the mutated entry, or
   * null when the run maps to no known session — the caller must then buffer the event and
   * resolve ownership (`GetRun`) instead of guessing.
   */
  applyRunAction(runId: string, action: ConversationAction): SessionEntry | null {
    const root = this.sessionRootForRun(runId);
    if (root === null) return null;
    const entry = this.entries.get(root);
    if (!entry) return null;
    entry.conversation = reduceConversation(entry.conversation, action);
    entry.touchedAtMs = this.now();
    if (entry.loadState !== "error" && hasSessionRoot(entry.conversation, entry.sessionRootRunId)) {
      entry.loadState = "ready";
      // Rows now include daemon/live data for the root turn; the cache no longer governs.
      if (action.type !== "runCreated") entry.fromCache = false;
    }
    this.mapRuns(entry);
    return entry;
  }

  /** Register a run created in this process (or a sub-agent child) onto a session. */
  attachRun(runId: string, sessionRootRunId: string): void {
    this.runToSession.set(runId, sessionRootRunId);
  }

  /**
   * Which session owns `runId`. The map is only an index over the retained timelines, so a miss
   * falls back to scanning them — ownership is a fact about the rows, not separate state that can
   * drift. This is what keeps a cancel or stream error from being dropped after the index is lost.
   */
  sessionRootForRun(runId: string): string | null {
    const mapped = this.runToSession.get(runId);
    if (mapped !== undefined && this.entries.has(mapped)) return mapped;
    for (const entry of this.entries.values()) {
      if (!entry.conversation.runs.some((r) => r.runId === runId)) continue;
      this.runToSession.set(runId, entry.sessionRootRunId);
      return entry.sessionRootRunId;
    }
    return null;
  }

  /** True when any retained session still has a non-terminal run (background tasks included). */
  anyActiveRun(): boolean {
    for (const entry of this.entries.values()) {
      if (activeRun(entry.conversation) !== null) return true;
    }
    return false;
  }

  /** Session root of the newest session with a live run; used to reattach after reload. */
  liveSessionRoot(): string | null {
    let best: SessionEntry | null = null;
    for (const entry of this.entries.values()) {
      if (activeRun(entry.conversation) === null) continue;
      if (best === null || entry.touchedAtMs > best.touchedAtMs) best = entry;
    }
    return best?.sessionRootRunId ?? null;
  }

  delete(sessionRootRunId: string): void {
    this.entries.delete(sessionRootRunId);
    for (const [runId, root] of [...this.runToSession]) {
      if (root === sessionRootRunId) this.runToSession.delete(runId);
    }
    if (this.focusedRoot === sessionRootRunId) this.focusedRoot = null;
  }

  /** Forget a workspace's sessions (workspace removed); live runs elsewhere are unaffected. */
  deleteWorkspace(matches: (workspaceRoot: string) => boolean): void {
    for (const entry of [...this.entries.values()]) {
      if (matches(entry.workspaceRoot)) this.delete(entry.sessionRootRunId);
    }
  }

  private touch(sessionRootRunId: string): void {
    const entry = this.entries.get(sessionRootRunId);
    if (entry) entry.touchedAtMs = this.now();
  }

  private mapRuns(entry: SessionEntry): void {
    for (const run of normalizeConversationState(entry.conversation).runs) {
      this.runToSession.set(run.runId, entry.sessionRootRunId);
    }
  }

  /** Drop least recently touched sessions; focused and live ones are never evicted. */
  private evict(): void {
    if (this.entries.size <= this.max) return;
    const candidates = [...this.entries.values()]
      .filter((e) => e.sessionRootRunId !== this.focusedRoot && activeRun(e.conversation) === null)
      .sort((a, b) => a.touchedAtMs - b.touchedAtMs);
    let over = this.entries.size - this.max;
    for (const entry of candidates) {
      if (over <= 0) break;
      this.delete(entry.sessionRootRunId);
      over -= 1;
    }
  }
}
