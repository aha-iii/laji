// Ordered outbound buffer for `runEvent` IPC messages.
//
// A `StreamRun` subscription delivers one frame per stored `run_events` row — both for a live
// turn and for the history of one that finished long ago. Forwarding each frame straight to the
// renderer costs one IPC message *and* one React commit per row, so opening a long session used
// to look like the whole conversation executing a second time.
//
// Two cadences, one buffer, keyed by run:
//
//   | mode     | flush                     | cap   | used for                       |
//   |----------|---------------------------|-------|--------------------------------|
//   | `live`   | fixed 40 ms beat          | 128   | a turn that is still executing |
//   | `replay` | 3 s *idle* timer          | 32768 | a finished turn's stored rows  |
//
// The live beat is fixed and never postponed by arrivals: a steadily flowing token stream must
// keep reaching the renderer, or the composer looks frozen mid-answer.
//
// The replay beat is idle-based, and that is what makes history static. Every arrival postpones
// the timer, so a burst read out of SQLite accumulates and lands as a single frame once the
// burst stops; the renderer then paints the turn once instead of growing it block by block. A
// finished turn's subscription closes by itself once the daemon is done reading its rows, and
// that close flushes the tail — the timer is only the fallback for a subscription that never
// finishes, which is why it can be generous. It stays bounded twice over: an idle timer that
// fires no matter what (so a stalled subscription can never strand rows), and a cap that splits
// an oversized turn into a few frames rather than one message the webview boundary would choke
// on.
//
// A replay *batch* (opening a session) goes further: `holdReplay` drops replayed rows outright and
// the owner posts the reduced timeline in one frame at the end. Measured on a 25-turn / 182k-event
// session, shipping the rows even in 1–8k-row frames kept the renderer's worst frame at 1.2–1.8 s.
//
// While such a batch is up, *live* rows are buffered silently instead of leaving on their beat: the
// turn being executed sits underneath the history that has not arrived yet, so letting it paint
// early is what makes a reopened running session look like a lone "thinking" line over an empty
// column. They are not dropped — the owner releases the batch after posting the timeline frame, and
// these rows land right behind it.
//
// Ordering contract: the owning session flushes this buffer before posting any other message
// type, so `snapshot` / `streamEnded` / timeline frames never overtake buffered events.

import type { RunEvent } from "@laji/client-core/shared/events";
import type { HostToWebview } from "@laji/client-core/shared/messages";

/** How one run's events are paced on the way out. */
export type RunEventFlushMode = "live" | "replay";

interface Bucket {
  /** Cadence the rows below were buffered under; a change flushes them first. */
  mode: RunEventFlushMode;
  events: RunEvent[];
  timer: ReturnType<typeof setTimeout> | null;
}

export interface RunEventPostBufferOptions {
  /** Downstream gate. Receives one `runEvent` (single row) or `runEventBatch` call per run. */
  post(msg: HostToWebview): void;
  /** Live cadence: fixed beat between flushes while a turn is executing. */
  liveFlushMs?: number;
  /** Live cadence: flush immediately at this many buffered rows. */
  liveMaxEvents?: number;
  /** Replay cadence: flush this long after the last arrival. */
  replayFlushMs?: number;
  /** Replay cadence: rows per frame before a large history is split. */
  replayMaxEvents?: number;
}

const DEFAULT_LIVE_FLUSH_MS = 40;
const DEFAULT_LIVE_MAX_EVENTS = 128;
const DEFAULT_REPLAY_FLUSH_MS = 3000;
/**
 * Safety valve on one finished turn's frame. It is deliberately far above a normal turn's row
 * count: splitting is what makes a *finished* turn paint in pieces — at 1024 the turn grew on
 * screen chunk by chunk, which is exactly the "it is re-executing in front of me" the replay
 * cadence exists to remove. A turn is stored history, so it lands as one frame when its read
 * settles; this cap only stops a pathologically long turn from becoming one giant message.
 */
const DEFAULT_REPLAY_MAX_EVENTS = 32768;

export class RunEventPostBuffer {
  private readonly buckets = new Map<string, Bucket>();
  private readonly liveFlushMs: number;
  private readonly liveMaxEvents: number;
  private readonly replayFlushMs: number;
  private readonly replayMaxEvents: number;
  /** Nesting depth of `holdReplay`; replayed rows are dropped while it is non-zero. */
  private holdDepth = 0;

  constructor(private readonly opts: RunEventPostBufferOptions) {
    this.liveFlushMs = opts.liveFlushMs ?? DEFAULT_LIVE_FLUSH_MS;
    this.liveMaxEvents = opts.liveMaxEvents ?? DEFAULT_LIVE_MAX_EVENTS;
    this.replayFlushMs = opts.replayFlushMs ?? DEFAULT_REPLAY_FLUSH_MS;
    this.replayMaxEvents = opts.replayMaxEvents ?? DEFAULT_REPLAY_MAX_EVENTS;
  }

  /** Queue one event for `runId`. Rows are emitted in arrival order, grouped per run. */
  push(runId: string, event: RunEvent, mode: RunEventFlushMode): void {
    // Held batch: replayed rows are dropped, not deferred. The caller posts the reduced timeline in
    // one frame when the batch ends, so shipping the rows first only grows the pane through content
    // it is about to be told about again.
    if (mode === "replay" && this.holdDepth > 0) return;
    // Live rows are kept but stay put until the batch releases — see the header. Buffered, not
    // dropped: the frame posted at release may be paged, and a row the renderer already has is
    // discarded on arrival anyway (stale seq), while a dropped one would be gone for good.
    const bucket = this.bucketFor(runId, mode);
    bucket.events.push(event);
    if (this.holdDepth > 0) return;

    const cap = mode === "live" ? this.liveMaxEvents : this.replayMaxEvents;
    if (bucket.events.length >= cap) {
      this.flushRun(runId);
      return;
    }

    if (mode === "live") {
      if (bucket.timer === null) {
        bucket.timer = setTimeout(() => this.flushRun(runId), this.liveFlushMs);
      }
      return;
    }

    if (bucket.timer !== null) clearTimeout(bucket.timer);
    bucket.timer = setTimeout(() => this.flushRun(runId), this.replayFlushMs);
  }

  /**
   * Hold a replayed batch back. While any hold is up, `replay` rows are dropped instead of shipped:
   * the caller sends the whole timeline with one frame when the batch ends (`releaseReplay`), which
   * is what makes opening a session one paint instead of tens of thousands of replayed events.
   *
   * Nested calls are counted, so overlapping batches cannot release each other's hold.
   */
  holdReplay(): void {
    this.holdDepth += 1;
  }

  /** Drop one hold; the outermost release emits whatever is still buffered. */
  releaseReplay(): void {
    if (this.holdDepth === 0) return;
    this.holdDepth -= 1;
    if (this.holdDepth > 0) return;
    this.flush();
  }

  /** Emit everything buffered. Called before any message that must not be overtaken. */
  flush(): void {
    // While a batch is held, nothing leaves: the reduced timeline frame owns the next paint, and
    // this is also reached from the frame's own post path.
    if (this.holdDepth > 0) return;
    for (const runId of [...this.buckets.keys()]) this.flushRun(runId);
  }

  dispose(): void {
    for (const bucket of this.buckets.values()) {
      if (bucket.timer !== null) clearTimeout(bucket.timer);
    }
    this.buckets.clear();
  }

  private bucketFor(runId: string, mode: RunEventFlushMode): Bucket {
    const existing = this.buckets.get(runId);
    if (existing && existing.mode === mode) return existing;
    // A run switches cadence at most once — when a finished turn's history and a live turn's
    // remainder meet — and rows already buffered under the old cadence are emitted first so
    // their order relative to the new rows is preserved.
    if (existing) {
      // Under a hold nothing may be emitted, so the rows are carried over in place instead of
      // flushed: they still sit in front of the new ones.
      if (this.holdDepth > 0) {
        if (existing.timer !== null) clearTimeout(existing.timer);
        const carried: Bucket = { mode, events: existing.events, timer: null };
        this.buckets.set(runId, carried);
        return carried;
      }
      this.flushRun(runId);
    }
    const created: Bucket = { mode, events: [], timer: null };
    this.buckets.set(runId, created);
    return created;
  }

  /**
   * Emit everything buffered for one run. Called when a subscription settles, so a finished turn
   * reaches the renderer as one frame instead of growing chunk by chunk.
   */
  flushRun(runId: string): void {
    const bucket = this.buckets.get(runId);
    if (!bucket) return;
    if (bucket.timer !== null) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    // Held: the rows stay buffered (and keep the bucket) until the batch releases. This is reached
    // from a stream settling mid-hold, which must not let a tail slip ahead of the timeline frame.
    if (this.holdDepth > 0) return;
    this.buckets.delete(runId);
    const events = bucket.events;
    if (events.length === 0) return;
    this.opts.post(
      events.length === 1
        ? { type: "runEvent", runId, event: events[0]! }
        : { type: "runEventBatch", runId, events },
    );
  }
}
