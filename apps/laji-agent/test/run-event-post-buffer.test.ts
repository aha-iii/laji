// The outbound run-event buffer is what decides how much of a replayed session the renderer
// paints at once: one frame per event is what made a finished conversation look like it was
// executing again. These cases pin both cadences and the ordering contract around them.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RunEvent } from "@laji/client-core/shared/events";
import type { HostToWebview } from "@laji/client-core/shared/messages";

import { RunEventPostBuffer } from "../src/main/run-event-post-buffer";

function delta(seq: number, text = "x"): RunEvent {
  return { kind: "delta", seq, text, timestampMs: seq } as RunEvent;
}

/** Event sequence numbers carried by one outbound message; guards the message union. */
function seqsOf(msg: HostToWebview): number[] {
  if (msg.type === "runEvent") return [msg.event.seq];
  if (msg.type === "runEventBatch") return msg.events.map((e) => e.seq);
  throw new Error(`unexpected message ${msg.type}`);
}

/** Run a buffered message belongs to; guards the message union. */
function runIdOf(msg: HostToWebview): string {
  if (msg.type === "runEvent" || msg.type === "runEventBatch") return msg.runId;
  throw new Error(`unexpected message ${msg.type}`);
}

describe("RunEventPostBuffer", () => {
  let sent: HostToWebview[];

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function buffer(opts: Partial<ConstructorParameters<typeof RunEventPostBuffer>[0]> = {}) {
    return new RunEventPostBuffer({
      post: (msg) => sent.push(msg),
      liveFlushMs: 40,
      liveMaxEvents: 4,
      replayFlushMs: 150,
      replayMaxEvents: 6,
      ...opts,
    });
  }

  it("holds live rows until the fixed beat, then sends one frame", () => {
    const subject = buffer();
    subject.push("r1", delta(1), "live");
    subject.push("r1", delta(2), "live");
    expect(sent).toHaveLength(0);

    vi.advanceTimersByTime(40);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "runEventBatch", runId: "r1" });
    expect(sent.map(seqsOf)).toEqual([[1, 2]]);
  });

  it("keeps the live beat fixed while arrivals continue", () => {
    const subject = buffer();
    subject.push("r1", delta(1), "live");
    vi.advanceTimersByTime(30);
    subject.push("r1", delta(2), "live");
    vi.advanceTimersByTime(10);

    // 40 ms after the first row, not 40 ms after the last one: a flowing answer must not stall.
    expect(sent).toHaveLength(1);
  });

  it("flushes live rows immediately at the live cap", () => {
    const subject = buffer();
    for (let seq = 1; seq <= 4; seq += 1) subject.push("r1", delta(seq), "live");
    expect(sent).toHaveLength(1);
  });

  it("accumulates a replayed history and sends it as a single frame once the burst stops", () => {
    const subject = buffer();
    subject.push("r1", delta(1), "replay");
    vi.advanceTimersByTime(100);
    subject.push("r1", delta(2), "replay");
    vi.advanceTimersByTime(100);
    subject.push("r1", delta(3), "replay");
    // Every arrival postponed the idle timer, so nothing has been sent yet.
    expect(sent).toHaveLength(0);

    vi.advanceTimersByTime(150);

    expect(sent).toHaveLength(1);
    expect(sent.map(seqsOf)).toEqual([[1, 2, 3]]);
  });

  it("bounds a replay: a stalled subscription cannot strand its rows", () => {
    const subject = buffer();
    subject.push("r1", delta(1), "replay");
    vi.advanceTimersByTime(1500);
    expect(sent).toHaveLength(1);
  });

  it("splits an oversized replay instead of building one message", () => {
    const subject = buffer();
    for (let seq = 1; seq <= 7; seq += 1) subject.push("r1", delta(seq), "replay");
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(150);
    expect(sent).toHaveLength(2);
  });

  it("emits rows buffered under the old cadence before a cadence switch", () => {
    const subject = buffer();
    subject.push("r1", delta(1), "replay");
    subject.push("r1", delta(2), "live");

    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(40);
    expect(sent).toHaveLength(2);
    expect(sent.map(seqsOf)).toEqual([[1], [2]]);
  });

  it("groups runs independently and flushes them all on demand", () => {
    const subject = buffer();
    subject.push("r1", delta(1), "replay");
    subject.push("r2", delta(1), "replay");
    subject.flush();

    expect(sent.map(runIdOf)).toEqual(["r1", "r2"]);
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(2);
  });

  it("ships a whole finished turn as one frame at the default cap", () => {
    // The default cap is a safety valve, not a chunk size: a finished turn must reach the renderer
    // in one frame, or it grows on screen piece by piece — the "it is re-executing" the replay
    // cadence exists to remove. 5000 rows is well inside a real turn here (stored turns run to
    // ~20k rows) and far above the old 1024 split.
    const subject = new RunEventPostBuffer({ post: (msg) => sent.push(msg) });
    for (let seq = 1; seq <= 5000; seq += 1) subject.push("r1", delta(seq), "replay");

    expect(sent).toHaveLength(0);
    subject.flushRun("r1");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "runEventBatch", runId: "r1" });
    expect(seqsOf(sent[0]!)).toHaveLength(5000);
  });

  it("stops emitting after dispose", () => {
    const subject = buffer();
    subject.push("r1", delta(1), "replay");
    subject.dispose();
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(0);
  });

  it("drops replayed rows while a batch is held", () => {
    const subject = buffer();
    subject.holdReplay();
    for (let seq = 1; seq <= 5; seq += 1) subject.push("r1", delta(seq), "replay");

    // The owner posts the reduced timeline itself once the batch ends, so nothing is buffered here —
    // not even after the idle timer would have fired.
    vi.advanceTimersByTime(10_000);
    expect(sent).toHaveLength(0);

    subject.releaseReplay();
    vi.advanceTimersByTime(10_000);
    expect(sent).toHaveLength(0);
  });

  it("keeps live rows back until the batch releases, then sends them in one frame", () => {
    const subject = buffer();
    subject.holdReplay();
    subject.push("r1", delta(1), "replay");
    subject.push("r1", delta(2), "live");
    subject.push("r1", delta(3), "live");

    // Not even the live beat or the live cap may let a row out early: the turn still executing sits
    // under history that has not arrived, and that is the shape the user sees as a lone "thinking"
    // line over an empty column.
    vi.advanceTimersByTime(10_000);
    expect(sent).toHaveLength(0);

    subject.releaseReplay();

    expect(sent.map(seqsOf)).toEqual([[2, 3]]);
  });

  it("keeps a settling stream's tail in place while a batch is held", () => {
    const subject = buffer();
    subject.holdReplay();
    subject.push("r1", delta(1), "live");
    subject.flushRun("r1");

    expect(sent).toHaveLength(0);

    subject.releaseReplay();
    expect(sent.map(seqsOf)).toEqual([[1]]);
  });

  it("lets no message overtake a held batch", () => {
    const subject = buffer();
    subject.holdReplay();
    subject.push("r1", delta(1), "live");
    subject.flush();

    expect(sent).toHaveLength(0);

    subject.releaseReplay();
    expect(sent.map(seqsOf)).toEqual([[1]]);
  });

  it("carries held rows over a cadence switch instead of losing them", () => {
    const subject = buffer();
    subject.push("r1", delta(1), "replay");
    subject.holdReplay();
    subject.push("r1", delta(2), "live");

    vi.advanceTimersByTime(10_000);
    expect(sent).toHaveLength(0);

    subject.releaseReplay();
    expect(sent.map(seqsOf)).toEqual([[1, 2]]);
  });

  it("stays held until the outermost release", () => {
    const subject = buffer();
    subject.holdReplay();
    subject.holdReplay();
    subject.push("r1", delta(1), "replay");
    subject.releaseReplay();
    subject.push("r1", delta(2), "replay");
    vi.advanceTimersByTime(10_000);
    expect(sent).toHaveLength(0);

    subject.releaseReplay();
    subject.push("r1", delta(3), "replay");
    vi.advanceTimersByTime(10_000);
    expect(sent.map(seqsOf)).toEqual([[3]]);
  });
});
