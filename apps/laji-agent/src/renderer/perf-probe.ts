// TEMPORARY streaming-performance probe — see docs/流式渲染丝滑化-改动与性能基线埋点.md
// Collects the numbers that justify the P0/P1/P2 smoothness work:
//   - delta→paint latency (host batch arrival → next rendered frame)
//   - commit rate (host messages dispatched per second ≈ React commits)
//   - long frames (longtask entries > 50 ms)
//   - streaming throughput (delta events / bytes per second)
//   - React commit cost (`<Profiler onRender>` actualDuration) and the timeline size being
//     rendered, so "每帧重渲整条时间线" can be confirmed or ruled out without guessing
//
// Removal: delete this file plus its touchpoints in App.tsx (import, installPerfProbe(),
// probeHostMessage(), probeTimelineSize(), the `<Profiler>` wrapper) — nothing else references it.

import type { HostToWebview } from "@laji/client-core/shared/messages";
import type { ConversationState } from "@laji/client-core/shared/model";

const WINDOW_MS = 10_000;
const LONG_FRAME_MS = 50;
const LATENCY_SAMPLES_MAX = 2_000;

interface ProbeReport {
  enabled: boolean;
  windowSeconds: number;
  commitsPerSec: number;
  hostBatches: number;
  deltaBatchesPerSec: number;
  deltaEventsPerSec: number;
  deltaKBPerSec: number;
  paintLatency: { p50: number; p95: number; max: number; samples: number } | null;
  longFramesPerSec: number;
  worstFrameMs: number;
  /** React commits (all phases) in the window; higher than batches/s means extra re-renders. */
  reactCommits: number;
  /** `<Profiler>` actualDuration for updates — the cost of re-rendering the chat tree. */
  commitMs: { p50: number; p95: number; max: number; samples: number } | null;
  /** Mounts are the "open a long session" first paint, a different beast from streaming commits. */
  mount: { max: number; count: number } | null;
  /** Timeline size seen at render time; `maxItems` is what a commit had to walk. */
  timeline: { items: number; runs: number; maxItems: number };
}

interface ProbeState {
  enabled: boolean;
  windowStart: number;
  hostBatches: number;
  deltaBatches: number;
  deltaEvents: number;
  deltaBytes: number;
  latencies: number[];
  pendingArrival: number | null;
  longFrames: number;
  worstFrameMs: number;
  observer: PerformanceObserver | null;
  timer: ReturnType<typeof setInterval> | null;
  reactCommits: number;
  commitMs: number[];
  mountMs: number[];
  timelineItems: number;
  timelineRuns: number;
  timelineMaxItems: number;
}

const state: ProbeState = {
  enabled: false,
  windowStart: 0,
  hostBatches: 0,
  deltaBatches: 0,
  deltaEvents: 0,
  deltaBytes: 0,
  latencies: [],
  pendingArrival: null,
  longFrames: 0,
  worstFrameMs: 0,
  observer: null,
  timer: null,
  reactCommits: 0,
  commitMs: [],
  mountMs: [],
  timelineItems: 0,
  timelineRuns: 0,
  timelineMaxItems: 0,
};

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function buildReport(): ProbeReport {
  const windowSeconds = Math.max(0.001, (performance.now() - state.windowStart) / 1000);
  const sorted = [...state.latencies].sort((a, b) => a - b);
  const commits = [...state.commitMs].sort((a, b) => a - b);
  return {
    enabled: state.enabled,
    windowSeconds: Math.round(windowSeconds * 10) / 10,
    commitsPerSec: Math.round((state.hostBatches / windowSeconds) * 10) / 10,
    hostBatches: state.hostBatches,
    deltaBatchesPerSec: Math.round((state.deltaBatches / windowSeconds) * 10) / 10,
    deltaEventsPerSec: Math.round((state.deltaEvents / windowSeconds) * 10) / 10,
    deltaKBPerSec: Math.round((state.deltaBytes / 1024 / windowSeconds) * 10) / 10,
    paintLatency:
      sorted.length > 0
        ? {
            p50: Math.round(percentile(sorted, 50) * 10) / 10,
            p95: Math.round(percentile(sorted, 95) * 10) / 10,
            max: Math.round(sorted[sorted.length - 1] * 10) / 10,
            samples: sorted.length,
          }
        : null,
    longFramesPerSec: Math.round((state.longFrames / windowSeconds) * 100) / 100,
    worstFrameMs: Math.round(state.worstFrameMs),
    reactCommits: state.reactCommits,
    commitMs:
      commits.length > 0
        ? {
            p50: Math.round(percentile(commits, 50) * 10) / 10,
            p95: Math.round(percentile(commits, 95) * 10) / 10,
            max: Math.round(commits[commits.length - 1] * 10) / 10,
            samples: commits.length,
          }
        : null,
    mount:
      state.mountMs.length > 0
        ? { max: Math.round(Math.max(...state.mountMs)), count: state.mountMs.length }
        : null,
    timeline: {
      items: state.timelineItems,
      runs: state.timelineRuns,
      maxItems: state.timelineMaxItems,
    },
  };
}

function resetWindow(): void {
  state.windowStart = performance.now();
  state.hostBatches = 0;
  state.deltaBatches = 0;
  state.deltaEvents = 0;
  state.deltaBytes = 0;
  state.latencies = [];
  state.longFrames = 0;
  state.worstFrameMs = 0;
  state.reactCommits = 0;
  state.commitMs = [];
  state.mountMs = [];
  state.timelineMaxItems = state.timelineItems;
}

function measurePaint(): void {
  // rAF fires right before the frame that will paint the dispatched state —
  // latency measured here is the arrival→commit+render cost for that batch.
  requestAnimationFrame(() => {
    if (state.pendingArrival === null) return;
    const latency = performance.now() - state.pendingArrival;
    state.pendingArrival = null;
    state.latencies.push(latency);
    if (state.latencies.length > LATENCY_SAMPLES_MAX) state.latencies.shift();
  });
}

/** Record one incoming host message. Cheap no-op when the probe is disabled. */
export function probeHostMessage(msg: HostToWebview): void {
  if (!state.enabled) return;
  if (msg.type !== "runEventBatch") return;
  state.hostBatches += 1;
  let bytes = 0;
  let streamEvents = 0;
  for (const event of msg.events) {
    if ((event.kind === "delta" || event.kind === "reasoning") && event.text) {
      bytes += event.text.length;
      streamEvents += 1;
    }
  }
  if (streamEvents > 0) {
    state.deltaBatches += 1;
    state.deltaEvents += streamEvents;
    state.deltaBytes += bytes;
    state.pendingArrival = performance.now();
    measurePaint();
  }
}

/**
 * Record the timeline size that is about to be rendered. Called during App's render, so it is a
 * cheap early-return when the probe is off; the size only exists here (host frames do not carry
 * it for `runEventBatch`).
 */
export function probeTimelineSize(conversation: ConversationState | null | undefined): void {
  if (!state.enabled || !conversation) return;
  const runs = conversation.runs;
  let items = 0;
  for (const run of runs) items += run?.items.length ?? 0;
  state.timelineRuns = runs.length;
  state.timelineItems = items;
  if (items > state.timelineMaxItems) state.timelineMaxItems = items;
}

/**
 * `<Profiler onRender>` sink: how long React actually spent rendering the chat tree. This is the
 * number that decides whether "每帧重渲整条时间线" is the bottleneck — the host-side batching and
 * the per-frame JS helpers are already measured separately and are far below this.
 */
export function probeCommit(
  _id: string,
  phase: "mount" | "update" | "nested-update",
  actualDuration: number,
): void {
  if (!state.enabled) return;
  state.reactCommits += 1;
  if (phase === "mount") {
    state.mountMs.push(actualDuration);
    return;
  }
  if (state.commitMs.length < LATENCY_SAMPLES_MAX) state.commitMs.push(actualDuration);
}

function start(): void {
  if (state.enabled) return;
  state.enabled = true;
  resetWindow();
  if (!state.observer && typeof PerformanceObserver !== "undefined") {
    try {
      state.observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.duration >= LONG_FRAME_MS) {
            state.longFrames += 1;
            state.worstFrameMs = Math.max(state.worstFrameMs, entry.duration);
          }
        }
      });
      state.observer.observe({ entryTypes: ["longtask"] });
    } catch {
      state.observer = null; // longtask unsupported in this engine — latency/rate metrics still work
    }
  }
  state.timer = setInterval(() => {
    const report = buildReport();
    const streaming = report.deltaEventsPerSec > 0 || report.hostBatches > 0;
    if (streaming) {
      const commit = report.commitMs;
      console.debug(
        `[perf-probe] ${report.windowSeconds}s · commits/s=${report.commitsPerSec} (react=${report.reactCommits}) · commit ms p50/p95/max=${commit ? `${commit.p50}/${commit.p95}/${commit.max} (n=${commit.samples})` : "n/a"} · mount max/count=${report.mount ? `${report.mount.max}ms/${report.mount.count}` : "n/a"} · timeline items=${report.timeline.items} (max ${report.timeline.maxItems}) runs=${report.timeline.runs} · delta/s=${report.deltaEventsPerSec} (${report.deltaKBPerSec} KB/s) · paint p50/p95/max=${report.paintLatency ? `${report.paintLatency.p50}/${report.paintLatency.p95}/${report.paintLatency.max}ms` : "n/a"} · longframes/s=${report.longFramesPerSec} (worst ${report.worstFrameMs}ms)`,
      );
    }
    resetWindow();
  }, WINDOW_MS);
}

function stop(): void {
  if (!state.enabled) return;
  state.enabled = false;
  state.observer?.disconnect();
  if (state.timer !== null) clearInterval(state.timer);
  state.timer = null;
}

/**
 * Install the probe (idempotent). Enabled when `localStorage["laji.perfProbe"] === "1"`,
 * or by default in Vite dev builds. Exposes `window.__lajiPerf` for on-demand control:
 * `__lajiPerf.report()` / `.reset()` / `.enable()` / `.disable()`.
 */
export function installPerfProbe(): void {
  if (typeof window === "undefined") return;
  const w = window as typeof window & {
    __lajiPerf?: { report(): ProbeReport; reset(): void; enable(): void; disable(): void };
  };
  if (w.__lajiPerf) return;
  w.__lajiPerf = {
    report: buildReport,
    reset: resetWindow,
    enable: start,
    disable: stop,
  };
  const forced = window.localStorage.getItem("laji.perfProbe") === "1";
  if (import.meta.env.DEV || forced) start();
}
